import { post } from "./api.js";
import { providerName } from "./format.js";
import { base, config, providers, sources, addModel, draftActions, syncToggle } from "./config-draft.js";
import { applyConfig, busy, connection, catalog, live, load, refreshAfterMutation, loadSources, message, statusSection } from "./state.js";
import { dismissOperation, sessionOverrides } from "./operations.js";
import { logout } from "./connection.js";

// Every action goes through here: one busy flag, one error path.
export async function run(fn) {
  if (busy.value) return;
  busy.value = true;
  try {
    return await fn();
  } catch (error) {
    message(error.message, true);
  } finally {
    busy.value = false;
  }
}

// Live pages consume the ordered stream. A polling page can use the write response directly.
async function savePins(change) {
  const { pinnedEpics } = await post("/api/epic-pins", change);
  if (connection.peek() !== "live") statusSection("pinnedEpics").value = pinnedEpics;
  return true;
}

export const actions = {
  pinEpic: (id, pinned) => run(() => savePins({ id, pinned })),
  importEpicPins: () => {
    const key = "factoryPinnedEpics";
    let old;
    try { old = JSON.parse(localStorage.getItem(key)); } catch { return; }
    if (!Array.isArray(old) || !old.length) return;
    return run(async () => {
      await savePins({ import: old });
      try { localStorage.removeItem(key); } catch { /* repeating the import is safe */ }
    });
  },
  refresh: () =>
    run(async () => {
      await load();
      if (providers.value.length) await catalog();
    }),
  logout: () => run(logout),
  // `kind` is "enabled" for ticket automation, or a config section with its own switch ("queue", "upstream", "repair", "triage").
  toggle: (kind) =>
    run(async () => {
      const section = kind === "enabled" ? null : kind;
      const enabled = !live.peek()[kind];
      await post(section ? `/api/${section}/enabled` : "/api/enabled", { enabled });
      const latest = await refreshAfterMutation();
      if (!latest) live.value = { ...live.peek(), [kind]: enabled };
      syncToggle(section, latest?.config ?? (section ? { [section]: { enabled } } : { enabled }));
    }),
  save: () =>
    run(async () => {
      const saved = config.peek();
      const result = await post("/api/config", { base: base.value, config: saved });
      if (!await refreshAfterMutation(true)) applyConfig(result.config ?? saved, true);
      message("Saved. New runs use these settings.");
    }),
  revert: () =>
    run(async () => {
      await load(true);
      message("Changes discarded.");
    }),
  catalog: () =>
    run(async () => {
      await catalog();
      message("Model catalog refreshed from T3.");
    }),
  ensureCatalog: () => {
    if (!providers.value.length) catalog().catch((e) => message(e.message, true));
  },
  cancelPlan: (id) =>
    run(async () => {
      await post(`/api/plans/${id}/cancel`, {});
      await refreshAfterMutation();
      message("Cancelled. Tickets already running finish on their own.");
    }),
  dismissPlanTicket: (planIds, taskId, key) =>
    run(async () => {
      try {
        for (const id of new Set(Array.isArray(planIds) ? planIds : [planIds])) await post(`/api/plans/${encodeURIComponent(id)}/dismiss`, { taskId });
      } finally {
        await refreshAfterMutation();
      }
      message(`Dismissed ${key || "ticket"} from the plan. Kanvil is unchanged.`);
    }),
  // The order queued runs, chains and running Epics get free slots in. The list moves at once; the next state settles it.
  orderPlans: async (ids) => {
    const at = (p) => { const i = ids.indexOf(p.id); return i < 0 ? ids.length : i; };
    statusSection("plans").value = [...(statusSection("plans").value ?? [])].sort((a, b) => at(a) - at(b));
    try { await post("/api/plans/order", { ids }); }
    catch (error) {
      message(error.message, true);
      return load(); // A rejected optimistic reorder produces no delta.
    }
    await refreshAfterMutation();
  },
  // The limits a running chain or Epic overrides from its next start on.
  planOverrides: (id, overrideLimits) =>
    run(async () => {
      await post(`/api/plans/${id}/overrides`, { overrideLimits });
      await refreshAfterMutation();
      message("Overrides saved. They apply to the tickets started next.");
      return true;
    }),
  // The providers or model a queued run, chain or running Epic runs on from its next start on.
  planProvider: (id, { provider, model = "auto" } = {}) =>
    run(async () => {
      const payload = model !== "auto" ? { model } : { model: "auto", ...(provider && provider !== "auto" ? { provider } : {}) };
      await post(`/api/plans/${encodeURIComponent(id)}/provider`, payload);
      await refreshAfterMutation();
      const label = model !== "auto"
        ? config.value?.models.find((m) => m.id === model)?.name ?? model
        : provider && provider !== "auto" ? providerName(provider) : "Auto";
      message(model !== "auto" ? `Model set to ${label}.` : `Provider set to ${label}.`);
      return true;
    }),
  dismissSessionTicket: (ids) =>
    run(async () => {
      try {
        for (const id of new Set(Array.isArray(ids) ? ids : [ids])) await post(`/api/session-tickets/${encodeURIComponent(id)}/dismiss`, {});
      } finally {
        await refreshAfterMutation();
      }
      message("Removed from Session tickets. Kanvil tickets are unchanged.");
      return true;
    }),
  // One forced triage pass in the scheduler, past the pause and the quota reserve.
  triageNow: () =>
    run(async () => {
      await post("/api/triage/run", {});
      message("Triage started for waiting reports.");
    }),
  // The owner's decision on one open inbox report: "retry" sends it through triage again, "promote" does so with the decision that it becomes a ticket, "close" cancels it.
  // With the quota reserve override selected, the first two run past the pause and the reserve, like Triage now. "run" always does, for that report alone.
  // A close names its reason ("cannot_reproduce", "out_of_scope" or "no_action"), which the report's followers are told.
  triageReport: (ticketId, key, action, confirmation, reason) =>
    run(async () => {
      await post(`/api/triage/reports/${encodeURIComponent(ticketId)}/${action}`, confirmation ? { confirmation } : reason ? { reason } : ["retry", "promote"].includes(action) && sessionOverrides.value.includes("reserve") ? { override: true } : {});
      await refreshAfterMutation();
      message({ retry: `${key} will be triaged again.`, promote: `${key} will become a ticket.`, close: `${key} closed.`, run: `${key} started.` }[action]);
    }),
  // One push through Cowtail at Now, whatever the per-event settings say.
  testNotification: () =>
    run(async () => {
      const result = await post("/api/cowtail/test", {});
      // A failed post answers HTTP 502, which `post` throws and `run` shows as an error.
      message(result.ok ? "Test notification sent" : "Phone notifications are off");
    }),
  stopJob: (id) =>
    run(async () => {
      await post(`/api/jobs/${id}/stop`, {});
      await refreshAfterMutation();
      message("Stop requested. T3 confirms on the next check.");
    }),
  dismissOperation,
  ...draftActions,
  addModel: () =>
    run(async () => {
      if (!providers.value.length) await catalog();
      addModel();
    }),
  ensureSources: () => {
    if (!sources.value) loadSources().catch((e) => message(e.message, true));
  },
};
