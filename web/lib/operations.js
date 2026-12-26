import { computed, signal } from "./h.js";
import { api, post } from "./api.js";
import { clone, uuid, ticketKey, cleanupOperationState, OVERRIDES, PROVIDERS } from "./format.js";
import { authenticated, blocked, refreshAfterMutation, message, operations, serverOffset, statusSection } from "./state.js";

const storage = globalThis.localStorage;
const defaultSessionOverrides = OVERRIDES.map(([key]) => key).filter(key => key !== "providers");
let savedSessionOverrides;
try { savedSessionOverrides = JSON.parse(storage?.getItem("factorySessionOverrides") ?? "null"); } catch {}
export const sessionOverrides = signal(Array.isArray(savedSessionOverrides) ? defaultSessionOverrides.concat("providers").filter(key => savedSessionOverrides.includes(key)) : defaultSessionOverrides);
export function setSessionOverrides(value) {
  sessionOverrides.value = [...value];
  storage?.setItem("factorySessionOverrides", JSON.stringify(value));
}
let savedSessionProvider;
try { savedSessionProvider = storage?.getItem("factorySessionProvider"); } catch {}
export const sessionProvider = signal(PROVIDERS.some(p => p.driver === savedSessionProvider) ? savedSessionProvider : "auto");
// A model preset narrows the provider choice to one model; "auto" lets the scheduler pick among the provider's automatic ones.
let savedSessionModel;
try { savedSessionModel = storage?.getItem("factorySessionModel"); } catch {}
export const sessionModel = signal(savedSessionModel || "auto");
export function setSessionModel(value) {
  sessionModel.value = value;
  storage?.setItem("factorySessionModel", value);
}
export function setSessionProvider(value) {
  if (value !== sessionProvider.value) setSessionModel("auto");
  sessionProvider.value = value;
  storage?.setItem("factorySessionProvider", value);
}

// When each project was last picked in a list filter, so the filter offers recent projects first.
let savedProjectUse;
try { savedProjectUse = JSON.parse(storage?.getItem("factoryProjectUse") ?? "null"); } catch {}
export const projectUse = signal(savedProjectUse && typeof savedProjectUse === "object" && !Array.isArray(savedProjectUse) ? savedProjectUse : {});
export function noteProjectUse(ids) {
  if (!ids.length) return;
  const now = Date.now();
  projectUse.value = { ...projectUse.value, ...Object.fromEntries(ids.map(id => [id, now])) };
  try { storage?.setItem("factoryProjectUse", JSON.stringify(projectUse.value)); } catch { /* private window: the order lasts until reload */ }
}

const saveOperations = () => storage?.setItem("factoryOperations", JSON.stringify(operations.value));
const request = (id) => operations.value.find((op) => op.id === id);
const needsOperation = (op) => !op.choiceHandled && !(op.state === "done" && ["dispatched", "plan-started"].includes(op.result?.data?.reason));
function updateOperation(id, patch) {
  operations.value = operations.value.map((op) => {
    if (op.id !== id) return op;
    const state = op.kind === "cleanup" && patch.result ? cleanupOperationState(patch.result) : patch.state ?? op.state;
    return { ...op, ...patch, state, ...(!["queued", "running"].includes(state) && !op.completedAt ? { completedAt: new Date(Date.now() + serverOffset).toISOString() } : {}), id, input: op.input };
  }).filter(needsOperation);
  saveOperations();
}

export function dismissOperation(id) {
  const op = operations.value.find((op) => op.id === id);
  if (!op || ["queued", "running"].includes(op.state)) return;
  operations.value = operations.value.filter((op) => op.id !== id);
  if (blocked.value?.id === id) blocked.value = null;
  saveOperations();
}

export function restoreOperation() {
  try {
    const saved = storage?.getItem("factoryOperations");
    const legacy = saved ? null : JSON.parse(storage?.getItem("factoryOperation") ?? "null");
    const restored = saved ? JSON.parse(saved) : legacy ? [legacy] : [];
    if (Array.isArray(restored)) operations.value = restored.filter(needsOperation);
    saveOperations();
    storage?.removeItem("factoryOperation");
  } catch {}
  return drainOperations();
}
// One drain owns both sending and reconciliation. A running request is never re-sent on recovery.
let draining = false;
async function drainOperations() {
  if (draining) return;
  draining = true;
  try {
    while (authenticated.value) {
      const op = operations.value.find((op) => ["queued", "running"].includes(op.state));
      if (!op) break;
      if (op.state === "queued") {
        // Persist the send intent first: an interrupted write must be reconciled, never replayed.
        updateOperation(op.id, { state: "running", notReceived: false });
        try {
          const path = op.kind === "cleanup" ? "/api/cleanup/actions" : op.input.reconcile ? `/api/tickets/${encodeURIComponent(op.input.ticket)}/reconcile` : "/api/dispatch";
          updateOperation(op.id, await post(path, op.input, { "Idempotency-Key": op.id }));
        } catch (error) {
          if (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
            updateOperation(op.id, { state: "failed", result: { data: { state: "failed", message: error.message, fields: error.fields } } });
          }
          message(error.message, true);
        }
      }
      if (request(op.id)?.state === "running") await pollOperation(op.id);
      if (request(op.id)?.state === "running") {
        if (!authenticated.value) break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      showBlockedChoice(op.id);
      if (authenticated.peek()) void refreshAfterMutation().catch(() => {});
    }
  } finally { draining = false; }
}
export async function pollOperation(id) {
  if (request(id)?.state !== "running") return;
  try {
    updateOperation(id, await api("/api/operations/" + id));
  } catch (error) {
    if (error.status === 404) {
      updateOperation(id, {
        state: "uncertain", notReceived: true,
        result: { data: { state: "uncertain", message: "The server has no record of this request. You can retry it with the same request ID." } },
      });
    }
    message("Checking dispatch status: " + error.message, true);
  }
}
const pending = computed(() => operations.value.filter(op => ["queued", "running", "uncertain"].includes(op.state)));
const pendingRequest = (matches) => pending.value.find(op => matches(op.input));
const pendingByTicket = computed(() => {
  const index = new Map();
  for (const op of pending.value) {
    const key = ticketKey(op.input.ticket);
    if (key && !index.has(key)) index.set(key, op);
  }
  return index;
});
// The saved request to start `ticket`, until its outcome is known.
export function pendingRun(ticket) {
  const key = ticketKey(ticket);
  return key ? pendingByTicket.value.get(key) : undefined;
}
// The same request while it still makes progress. An uncertain one waits on the owner in the notification area instead.
export function startingRun(ticket) {
  const op = pendingRun(ticket);
  return op?.state === "uncertain" ? undefined : op;
}
export function pendingReview(repo) {
  return !!repo && !!pendingRequest((input) => input.upstream?.toLowerCase() === repo.toLowerCase());
}
export const pendingEpic = (epic) => !!epic && !!pendingRequest((input) => input.epic === epic);
// `origin` names the page that started the request; it stays on the saved request, never in the dispatch input.
export function startRun(input, origin) {
  if (pendingRun(input.ticket) || pendingReview(input.upstream) || pendingEpic(input.epic)) return null;
  return enqueueOperation(input, "dispatch", undefined, origin);
}
function enqueueOperation(input, kind = "dispatch", cleanupTargets, origin) {
  const id = uuid();
  if (kind === "dispatch" && input.ticket && !("ticketKeyRevision" in input) && statusSection("ticketKeyRevision").value) input = { ...input, ticketKeyRevision: statusSection("ticketKeyRevision").value };
  operations.value = [...operations.value, { id, input: clone(input), kind, state: "queued", ...(cleanupTargets ? { cleanupTargets: clone(cleanupTargets) } : {}), ...(origin ? { origin } : {}) }];
  saveOperations();
  void drainOperations();
  return id;
}
export function retryRequest(id) {
  const op = request(id);
  if (!op?.notReceived || op.state !== "uncertain") return;
  operations.value = [...operations.value.filter((op) => op.id !== id), { ...op, state: "queued", notReceived: false }];
  saveOperations();
  void drainOperations();
}
export function showBlockedChoice(id) {
  const op = request(id), d = op?.result?.data;
  if (blocked.value || op?.choiceHandled || d?.reason !== "blocked-ticket-plan-required" || !op.input?.ticket || op.input.chain) return;
  blocked.value = { id: op.id, input: clone(op.input), ticket: d.ticket, tree: d.tree, message: d.message };
}
function answerRequest(choice, reason, extra) {
  const op = request(choice?.id);
  if (!op || op.choiceHandled || op.result?.data?.reason !== reason) return;
  updateOperation(op.id, { choiceHandled: true });
  return startRun({ ...op.input, ticketKeyRevision: op.input.ticketKeyRevision, ...extra }, op.origin);
}
export function runChain(mode) {
  const choice = blocked.value;
  blocked.value = null;
  if (!["first", "all"].includes(mode)) return;
  return answerRequest(choice, "blocked-ticket-plan-required", { chain: mode });
}

// Cleanup uses the same persisted, non-replaying request queue as dispatch.
async function cleanupRead(path, input, signal, get = false) {
  const inspectionId = uuid();
  const cancel = () => { if (!get) void post("/api/cleanup/cancel", { inspectionId }).catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await api(get ? path + "?" + new URLSearchParams(Object.entries(input).filter(([, v]) => v !== "" && v != null)) : path,
      { signal, ...get ? {} : { method: "POST", body: JSON.stringify({ ...input, inspectionId }) } });
  } finally { signal?.removeEventListener("abort", cancel); }
}
export const loadCleanup = (filters = {}, signal) => cleanupRead("/api/cleanup", { ...filters, actions: 0 }, signal, true);
export async function inspectCleanup(target, review = false, signal) {
  const detail = await cleanupRead("/api/cleanup/" + (review ? "review" : "inspect"), target, signal);
  for (const action of detail.actions ?? []) {
    const op = request(action.id);
    if (op?.kind === "cleanup" && ["confirmed", "failed", "uncertain"].includes(action.state)) updateOperation(op.id, { state: "done", result: { ...op.result, data: action } });
  }
  return detail;
}
export function cleanupOperationHolds(op, target) {
  if (["queued", "running", "uncertain"].includes(op.state)) return true;
  return op.result?.data?.state === "uncertain" && !op.result.data.outcomes?.some(o => o.path === target.path && ["confirmed", "failed"].includes(o.state));
}
export function startCleanup(input, target) {
  const pending = operations.value.filter(op => op.kind === "cleanup" && (["queued", "running", "uncertain"].includes(op.state) || op.result?.data?.state === "uncertain"));
  // Old saved force requests have no target metadata; preserve their conservative hold until reconciled.
  if (pending.some(op => op.input.type === "force" && !op.cleanupTargets)) return null;
  const key = t => `${t.projectId}:${t.path}`;
  const held = new Set(pending.flatMap(op => (op.cleanupTargets ?? op.input.targets ?? []).filter(t => cleanupOperationHolds(op, t))).map(key));
  if (input.type === "force") {
    if (pending.some(op => op.input.reviewId === input.reviewId) || target && held.has(key(target))) return null;
    return enqueueOperation(input, "cleanup", target ? [target] : undefined);
  }
  const seen = new Set();
  const targets = input.targets.filter(t => { const k = key(t); if (held.has(k) || seen.has(k)) return false; seen.add(k); return true; });
  // One request per worktree, sent in order, so each row settles on its own as soon as it is done.
  let first = null;
  for (const target of targets) { const id = enqueueOperation({ ...input, targets: [target] }, "cleanup", [target]); first ??= id; }
  return first;
}
export function stopCleanupQueue() {
  operations.value = operations.value.map(op => op.kind === "cleanup" && op.state === "queued" ? { ...op, state: "cancelled", result: { data: { message: "Stopped before sending", outcomes: (op.cleanupTargets ?? op.input.targets ?? []).map(t => ({ path: t.path, state: "cancelled", message: "Stopped before sending" })) } } } : op);
  saveOperations();
}
