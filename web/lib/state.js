// All snapshots, deltas and reloads enter through applyState.
import { signal, computed, batch } from "./h.js";
import { api } from "./api.js";
import { config, providers, sources, syncDraft } from "./config-draft.js";
import { nowSections, issueProblems, operationText, PROVIDERS } from "./format.js";

// The running build: its release tag, else its short commit SHA.
export const version = signal("");
export const authenticated = signal(null); // null while unknown
export const unavailable = signal(false); // A failed state read or an offline browser, independent of SSE retry.
export const connection = signal("connecting"); // connecting | live | retrying | polling | offline
const sectionSignals = new Map();
const sectionKeys = signal([]);
// A newer snapshot supersedes outstanding field reads even when its values compare equal.
const pendingFields = new Map();
export function statusSection(key) {
  if (!sectionSignals.has(key)) sectionSignals.set(key, signal(undefined));
  return sectionSignals.get(key);
}
function writeStatus(next, delta = false) {
  batch(() => {
    if (!delta) pendingFields.clear();
    const previous = sectionKeys.peek();
    const keys = delta ? [...new Set([...previous, ...Object.keys(next)])] : Object.keys(next);
    if (previous.length !== keys.length || keys.some((key, i) => key !== previous[i])) sectionKeys.value = keys;
    if (!delta) for (const key of previous) {
      if (!Object.hasOwn(next, key)) statusSection(key).value = undefined;
    }
    for (const [key, value] of Object.entries(next)) {
      pendingFields.delete(key);
      const section = statusSection(key), current = section.peek();
      // The stream already compares deltas, including metadata-only session updates.
      if (!delta && current !== value && typeof value === "object" && JSON.stringify(current) === JSON.stringify(value)) continue;
      section.value = value;
    }
  });
}

// Epics, Up next and session-ticket rows come only to a page that asks: a view reads one through `needSection`.
// Batch new sections into the next stream snapshot. Without a stream request just the missing fields.
const held = new Set(), active = new Set(), demand = new Map();
export const requestedSections = () => [...held];
let resize, release, scheduled = false;
export function setSectionHandler(handler) {
  resize = handler;
}
// Only consumers of the on-demand signal count. A passive status read (e.g. the
// shell's session count) must neither fetch the rows nor keep them subscribed.
export function needSection(key) {
  if (!demand.has(key)) demand.set(key, computed(() => statusSection(key).value, {
    watched() {
      active.add(key);
      if (!held.has(key) && !scheduled) {
        scheduled = true;
        queueMicrotask(readWanted);
      }
    },
    unwatched() {
      active.delete(key);
      clearTimeout(release);
      release = setTimeout(readWanted, 200);
    },
  }));
  return demand.get(key);
}
async function readWanted() {
  scheduled = false;
  clearTimeout(release);
  const keys = [...active].filter(key => !held.has(key));
  if (!keys.length && active.size === held.size) return;
  for (const key of held) if (!active.has(key)) held.delete(key);
  for (const key of keys) held.add(key);
  if (!authenticated.peek() || resize?.() || !keys.length) return;
  for (const key of keys) pendingFields.set(key, keys);
  try {
    const { status = {} } = await api(`/api/state?fields=${keys}`);
    const missing = keys.filter(key => held.has(key) && Object.hasOwn(status, key) && pendingFields.get(key) === keys);
    writeStatus(Object.fromEntries(missing.map(key => [key, status[key]])), true);
  } catch { /* the next stream or fallback read includes the requested sections */ }
}
// Until its rows arrive the section is a count, which a list reads as not there yet.
export const sessionTicketList = () => {
  const s = needSection("sessionTickets").value;
  return s?.rows ? s : undefined;
};
// Without its rows the stream still sends the session-ticket count and collection error.
export const sessionTicketCount = () => {
  const s = statusSection("sessionTickets").value;
  return s?.rows?.length ?? s?.total ?? 0;
};
const snapshot = computed(() => Object.fromEntries(sectionKeys.value.map(key => [key, statusSection(key).value])));
export const status = {
  get value() { return snapshot.value; },
  set value(next) { writeStatus(next); },
};
// A decision is historical; a later provider reading owns the current allowance display.
export function quotaFor(driver) {
  const direct = statusSection("decision").value?.quota;
  return [(statusSection("streams").value || []).find(s => s.driver === driver)?.quota, direct?.driver === driver ? direct : null]
    .filter(Boolean).sort((a, b) => (Date.parse(b.capturedAt) || 0) - (Date.parse(a.capturedAt) || 0))[0];
}
export const journal = computed(() => statusSection("journal").value ?? []);
export const history = signal(null); // every job, newest first, loaded on demand

// The driver behind a provider instance, from T3's catalog once loaded; an instance named after its driver needs no catalog.
// `knownDriver` is undefined for an instance the catalog has not named yet; `instanceDriver` assumes Claude for display.
export const knownDriver = (instanceId) => providers.value.find((p) => p.instanceId === instanceId)?.driver ?? PROVIDERS.find((p) => p.driver === instanceId)?.driver;
export const instanceDriver = (instanceId) => knownDriver(instanceId) ?? "claudeAgent";
// Runtime labels arrive with the state, independently of the on-demand project catalog.
const runtimeLabels = signal({ name: "T3 Code", shortName: "T3" });
export const runtimeName = () => runtimeLabels.value.name;
export const runtimeShortName = () => runtimeLabels.value.shortName;
// The tracker's display name from its catalog; before that loads, the configured kind, capitalized.
export const trackerName = () => sources.value?.tracker.name ?? config.value.tracker.kind.replace(/^./, (c) => c.toUpperCase());
export const live = signal({ enabled: false, schedule: {}, queue: true, upstream: false, repair: false, triage: false, concurrency: { claude: 1, codex: 1, antigravity: 1 } });
export const busy = signal(false);
export const operations = signal([]);
export const launchOperations = computed(() => operations.value.filter(op => op.kind !== "cleanup"));
export const blocked = signal(null); // a manual ticket waiting on other tickets: the user picks how to run it
export const notice = signal(null);

// Requests started from Session tickets or Triage that ended without starting. The page keeps its rows in place and
// reports these in the notification area instead of adding request rows.
export const SESSION_ORIGIN = "session-tickets", TRIAGE_ORIGIN = "triage";
const startProblem = (op) => {
  const key = op.input.ticket, d = op.result?.data;
  const title = d?.reason === "blocked-ticket-plan-required" ? `${key} waits on other tickets` : op.state === "uncertain" ? `Couldn't confirm ${key} started` : `Couldn't start ${key}`;
  return { title, cause: operationText(op), subjects: [], raw: [], op };
};
export const milestoneFeeds = {
  "thread.needs_input": "Questions and approvals",
  "thread.input_resolved": "Input resolutions",
  "thread.run_settled": "Turn outcomes",
  "pr.watch_wake": "PR watch wakes",
};
// Problems listed by the top bar's notification area, each with the page it affects.
export const issues = computed(() => {
  const failed = (origin) => {
    const list = operations.value.filter((op) => op.origin === origin && !["queued", "running"].includes(op.state));
    return list.length && { problems: list.map(startProblem) };
  };
  const feedErrors = Object.entries(statusSection("milestones").value?.feeds ?? {}).filter(([, feed]) => feed.error);
  return [
    { source: "T3 session milestones", href: "/settings/sources", error: feedErrors.length && {
      problems: feedErrors.map(([name, feed]) => ({ title: milestoneFeeds[name], cause: feed.error, subjects: [], raw: [] })),
    } },
    { source: "Session tickets", href: "/queue?origin=sessions", error: statusSection("sessionTickets").value?.error },
    { source: "Epics", href: "/queue?view=epics", error: statusSection("epicsError").value },
    { source: "Session ticket starts", href: "/queue?origin=sessions", note: "Not started", error: failed(SESSION_ORIGIN) },
    { source: "Triage starts", href: "/queue?origin=reports", note: "Not started", error: failed(TRIAGE_ORIGIN) },
  ].filter((i) => i.error);
});
export const issueCount = computed(() => issues.value.reduce((n, i) => n + issueProblems(i.error).length, 0));
export const issuesOpen = signal(false);

// Ticks every second while the tab is visible so relative times stay honest. Read it through `RelativeTime`, or in a
// component whose structure depends on the time: any component that reads it re-renders whole every second.
export const clock = signal(Date.now());
export let serverOffset = 0; // server clock minus browser clock
export const serverNow = () => clock.value + serverOffset;

export const jobs = computed(() => statusSection("jobs").value || []);
export const waitingCount = computed(() => jobs.value.filter((j) => j.state === "waiting").length);
export const dashboard = computed(() => nowSections({
  jobs: jobs.value, plans: statusSection("plans").value ?? [], operations: launchOperations.value,
  reports: statusSection("triageReports").value ?? [], issues: issues.value,
}));

export function message(text, error = false) {
  notice.value = text ? { text, error, at: Date.now() } : null;
}

export function applyConfig(saved, reset) {
  syncDraft(saved, reset);
  live.value = {
    enabled: saved.enabled,
    schedule: saved.schedule ?? {},
    queue: saved.queue?.enabled !== false,
    upstream: !!saved.upstream?.enabled,
    repair: !!saved.repair?.enabled,
    triage: !!saved.triage?.enabled,
    concurrency: saved.concurrency,
  };
}

export function applyState(data, reset = false) {
  batch(() => {
    const update = data.delta && data.sessionMeta;
    const rows = update && statusSection("sessionTickets").peek()?.rows;
    writeStatus(rows ? { ...data.status, sessionTickets: { at: update.at, error: update.error, rows } } : data.status, data.delta);
    if (data.now) serverOffset = Date.parse(data.now) - Date.now();
    if (!data.delta || Object.hasOwn(data, "version")) version.value = data.version ?? "";
    if (data.runtimeName && data.runtimeShortName) runtimeLabels.value = { name: data.runtimeName, shortName: data.runtimeShortName };
    if (data.config) applyConfig(data.config, reset);
    unavailable.value = false;
    authenticated.value = true;
    if (!["live", "retrying"].includes(connection.value)) connection.value = "polling";
  });
  if (history.value && (!data.delta || Object.hasOwn(data.status, "recent"))) loadHistory().catch(() => {});
}

// A dead VPN route can leave fetch pending even though the phone still has internet.
export function stateReadSignal(signal) {
  const timeout = AbortSignal.timeout(15000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
export async function load(reset = false, { quiet = false, signal } = {}) {
  try {
    const asked = requestedSections(), data = await api(`/api/state?with=${asked}`, { signal: stateReadSignal(signal) });
    if (signal?.aborted) return;
    // A section asked for while this read was out is missing from it: merge the rest, so that section stays.
    const late = requestedSections().filter((key) => !asked.includes(key));
    applyState(late.length ? { ...data, delta: true, status: Object.fromEntries(Object.entries(data.status ?? {}).filter(([key]) => !late.includes(key))) } : data, reset);
    return data;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error.status !== 401 && (!quiet || connection.peek() !== "live")) {
      unavailable.value = true;
      connection.value = quiet ? "retrying" : "offline";
    }
    if (!quiet && authenticated.value) message(error.message, true);
    throw error;
  }
}
// Explicit refreshes and recovery still read state. A successful mutation already
// has a push on the way when the event stream is live.
export async function refreshAfterMutation(reset = false) {
  if (connection.peek() !== "live") return load(reset);
}
export async function catalog() {
  providers.value = (await api("/api/models")).providers ?? [];
}
export async function loadSources() {
  sources.value = await api("/api/sources");
}

// The first read loads every job; later reads ask for the jobs changed since the newest change already loaded and merge them by ID.
// Serialize reads within a session. A new sign-in neither waits for nor accepts old responses.
let historySession;
export function resetHistory() {
  historySession = undefined;
  history.value = null;
}
const changedAt = (j) => Math.max(Date.parse(j.createdAt) || 0, Date.parse(j.completedAt) || 0, Date.parse(j.dismissedAt) || 0);
export function loadHistory() {
  const session = historySession ??= { read: Promise.resolve() };
  const read = session.read.then(() => readHistory(session));
  session.read = read.catch(() => {});
  return read;
}
async function readHistory(session) {
  if (session !== historySession) return;
  if (!history.value || !session.cursor) {
    const rows = await api("/api/history");
    if (session !== historySession) return;
    history.value = rows;
    const newest = Math.max(0, ...rows.map(changedAt));
    session.cursor = newest ? new Date(newest).toISOString() : undefined;
    return;
  }
  const { jobs: changed, cursor } = await api(`/api/history?after=${encodeURIComponent(session.cursor)}`);
  if (session !== historySession) return;
  session.cursor = cursor;
  if (!changed.length) return;
  const byId = new Map(changed.map((j) => [j.id, j])), rows = history.value.map((j) => { const next = byId.get(j.id); byId.delete(j.id); return next ?? j; });
  history.value = byId.size ? [...byId.values(), ...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) : rows;
}
export const loadRun = (id) => api(`/api/jobs/${id}/report`);
