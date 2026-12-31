// Pure formatting helpers and vocabulary shared by views and the store.
export const clone = (value) => structuredClone(value);

// The same ticket metadata is projected on queued tickets, held rows, and recorded runs.
// A ticket in an Epic is hidden unless the Epic tickets choice is on; only Queue ticket rows carry `epicId`.
export function matchesRunFilters(row, filters = {}, query = "") {
  const includes = (values, value) => !values?.length || values.includes(value);
  const tags = filters.tags ?? [], labels = row.labels ?? [];
  const text = query.trim().toLowerCase();
  return (!row.epicId || !!filters.epicTickets?.includes("show")) &&
    includes(filters.projects, row.projectId) &&
    includes(filters.difficulties, row.difficulty) &&
    includes(filters.priorities, row.priority) &&
    (!filters.sessions?.length || (row.sources ?? []).some(source => filters.sessions.includes(source.threadId))) &&
    (!tags.length || (filters.tagMode === "and" ? tags.every(tag => labels.includes(tag)) : tags.some(tag => labels.includes(tag)))) &&
    !(filters.tagsNot ?? []).some(tag => labels.includes(tag)) &&
    (!text || [row.key, row.label, row.title].some(value => value?.toLowerCase().includes(text)));
}
// Every row Up next can show: what Forge starts by itself and, from projects left out of automatic work, what only the
// owner starts.
export const queueTickets = (up) => [...(up?.tickets ?? []), ...(up?.manual?.tickets ?? [])];
// The rows of one list that wait: held by Forge, then the ones Kanvil holds.
export const heldRows = (list) => [...(list?.held ?? []), ...(list?.onHold ?? [])];
export const queueHeld = (up) => [...heldRows(up), ...heldRows(up?.manual)];

// Held rows may have only a key. Index both identities once for the whole list.
export function openTickets(jobs, plans = []) {
  const ids = new Set(), keys = new Set();
  const add = (id, key) => {
    if (id) ids.add(id);
    const normalized = ticketKey(key);
    if (normalized) keys.add(normalized);
  };
  for (const job of jobs) if (isOpen(job)) add(job.taskId, job.ticketKey);
  for (const plan of plans) if (plan.state === "active" && plan.target) add(plan.target.id, plan.target.key);
  return (t) => ids.has(t.id) || keys.has(ticketKey(t.key));
}

// An Epic's tickets as its list filters them: each also carries its Epic's labels. An Epic whose tickets are all hidden
// from Forge still has a row to match. Only filters read these; limits and routing read a ticket's own labels.
const withEpicLabels = (epic, t) => epic.labels?.length ? { ...t, labels: [...(t.labels ?? []), ...epic.labels] } : t;
export const epicFilterRows = (epic) => (epic.tickets.length ? epic.tickets : [{}]).map(t => withEpicLabels(epic, t));
// How an Epic answers a search and filters. Its title matches the whole Epic; otherwise they narrow its tickets, and
// `show` tells which are left. Nothing narrows without a search or filter, so every Epic is `listed` then.
export function matchEpic(epic, filters, query) {
  const titled = !!query.trim() && epic.title.toLowerCase().includes(query.trim().toLowerCase());
  const show = t => matchesRunFilters(withEpicLabels(epic, t), filters, titled ? "" : query);
  const narrowed = hasRunFilters(filters) || (!!query.trim() && !titled);
  return { show, narrowed, listed: !narrowed || epicFilterRows(epic).some(show) };
}
// The configured projects of an Epic's own tickets, the one with most of them first; a tie goes to config order.
export function epicProjects(epic, projects) {
  const own = p => epic.tickets.filter(t => !t.outside && t.projectId === p.trackerProjectId).length;
  return projects.filter(own).toSorted((a, b) => own(b) - own(a));
}
// Undefined when none of its tickets is in a configured project.
export const mainProject = (epic, projects) => epicProjects(epic, projects)[0];

// Running plans replace their catalog entries and can outlive them.
export function openEpicRows(plans, epics) {
  const running = plans.filter(p => p.epic && p.state === "active");
  const ids = new Set(running.map(p => p.epic.id));
  return [...running, ...epics.filter(row => !ids.has(row.id))];
}

// Reports also arrive directly in the delivery project. A journal entry supplies provenance
// when available, and its listing decision wins over a stale Up next snapshot.
export function reportRows(tickets, results, openRun) {
  const rows = new Map();
  for (const t of tickets) {
    if (t.automationReady && t.labels?.includes("from-user-report") && !openRun(t)) rows.set(t.id, t);
  }
  // Apply the newest decision last, including a removal after a launch.
  for (const event of results.toReversed()) {
    const t = event.promotedTicket;
    if (!t) continue;
    if (t.listed) rows.set(t.taskId, { ...t, id: t.taskId, event, createdAt: event.time });
    else rows.delete(t.taskId);
  }
  return [...rows.values()];
}
// A verdict in the owner's words; the journal's own wording covers the rest.
const verdictTitle = { spam: () => "Looks like spam", "needs-info": () => "Needs more information", duplicate: (d) => (d.duplicateOf ? `Duplicate of ${d.duplicateOf}${d.unconfirmed ? `, not confirmed: ${d.unconfirmed}` : ""}` : "Duplicate"), "already-exists": () => "Already in the code" };
// The outcomes a second triage can change. The others repeat until the owner acts in the tracker.
const RETRY = ["triaged", "triage-failed", "promotion-blocked", "needs-owner"];

// The report's own title is untrusted, so a report row is titled with its journal outcome instead.
export const outcomeText = (event) => {
  const verdict = event.data.outcome === "triaged" && verdictTitle[event.data.verdict];
  if (verdict) return verdict(event.data);
  const key = event.data.ticket, raw = event.text.startsWith(`${key} `) ? event.text.slice(key.length + 1) : event.text;
  return raw ? raw[0].toUpperCase() + raw.slice(1) : key;
};

// What the owner can do with an open report, the likeliest first. Making a ticket sends the report through triage
// again with the owner's decision, so it is promoted past the checks that only exist to ask the owner. Closing cancels
// the tracker ticket. Both of those ask first. Rows and the ticket panel show the same list.
const PROMOTE = ["triaged", "promotion-blocked", "needs-owner"];
// A spam verdict closes nothing until the owner confirms it, or sends the report back through triage with Not spam.
const promoteLabel = { duplicate: "Not a duplicate", "already-exists": "Not in the code", "needs-owner": "Approve" }, closeLabel = { duplicate: "Confirm duplicate", "already-exists": "Confirm and close", spam: "Confirm spam" };
export function reportDecisions(d) {
  const key = d.ticket, state = d.outcome === "triaged" ? d.verdict : d.outcome, spam = state === "spam";
  const confirmation = state === "duplicate" && d.duplicateOf ? d.confirmation : undefined;
  const close = { id: "close", icon: "x", label: closeLabel[state] ?? "Close report", name: spam ? `Confirm ${key} is spam` : `Close ${key}`,
    confirmation, reason: spam ? "no_action" : undefined, dialog: confirmation
      ? { title: `Confirm ${key} as a duplicate of ${d.duplicateOf}?`, message: `This closes ${key}, links its feedback to ${d.duplicateOf} and adds what it reports there as a comment.`, label: "Confirm duplicate" }
      : spam ? { title: `Close ${key} as spam?`, message: `${key} is cancelled in its inbox${d.feedback ? " and anyone following it is told it was closed" : ""}.`, label: "Confirm spam" }
      : { title: `Close ${key}?`, message: `${key} is cancelled in its inbox and leaves this page. Nothing is created from it.${d.feedback ? " Anyone following it is told the reason." : ""}`, label: "Close report", ...(d.feedback ? { choices: { label: "Reason", options: CLOSE_REASONS } } : {}) } };
  if (spam) return [close, { id: "retry", icon: "sync", label: "Not spam", name: `${key} is not spam: triage it again` }];
  return [
    PROMOTE.includes(d.outcome) && { id: "promote", icon: "plus", label: promoteLabel[state] ?? "Create ticket anyway", name: `Make a ticket of ${key}`,
      dialog: { title: `Make a ticket of ${key}?`, message: `${key} is triaged again with your decision and becomes a ticket in ${d.project} that automation can start. It is still stopped if it reads as spam or fails the safety review.`, label: "Create ticket" } },
    RETRY.includes(d.outcome) && { id: "retry", icon: "sync", label: "Triage again", name: `Triage ${key} again` },
    close,
  ].filter(Boolean);
}
export const workingInbox = (reports) => reports.filter(event => event.data.stage === "working");

// The unfiltered tab badges count what the list filters show. The header separately
// counts everything ready or held, including Epic members, except runs already open.
export function queueCounts({ upNext, epics, plans, jobs, sessionTickets, triageResults, triageReports }) {
  const tickets = queueTickets(upNext), open = openTickets(jobs, plans);
  const visible = rows => rows.filter(row => matchesRunFilters(row)).length;
  return {
    next: visible(tickets), epics: openEpicRows(plans, epics).length, sessions: visible(sessionTickets.rows),
    reports: visible(reportRows(tickets, triageResults, open)), inbox: workingInbox(triageReports).length,
    ready: upNext && tickets.filter(t => !open(t)).length, held: upNext && queueHeld(upNext).filter(t => !open(t)).length,
  };
}
// Project filter choices: the ones this browser picked most recently, then the ones with the most rows, then config order.
export function projectsByUse(projects, used = {}, rows = []) {
  const count = new Map();
  for (const row of rows) count.set(row.projectId, (count.get(row.projectId) ?? 0) + 1);
  const id = p => p.trackerProjectId;
  return projects.toSorted((a, b) => (used[id(b)] ?? 0) - (used[id(a)] ?? 0) || (count.get(id(b)) ?? 0) - (count.get(id(a)) ?? 0));
}
// Whether any filter a queue row can fail is on.
export const hasRunFilters = (filters = {}) => ["projects", "tags", "tagsNot", "difficulties", "priorities"].some(key => filters[key]?.length);

// A ticket key as Forge stores it, and the bounded form accepted from outside in either case.
export const ticketKeyPattern = /^[A-Z0-9]+-\d+$/;
export const boundedTicketKeyPattern = /^[A-Za-z0-9]{1,32}-\d{1,9}$/;
export function ticketKey(value) {
  const key = value?.trim().toUpperCase() ?? "";
  return ticketKeyPattern.test(key) ? key : "";
}

// Text typed or pasted into a ticket-number field: a key such as FORGE-48 gives its own number and, when it names one of `keys`, that project; anything else keeps its digits.
export function parseTicketInput(text, keys = []) {
  const match = text.match(/([A-Za-z][A-Za-z0-9]*)-(\d+)/);
  if (!match) return { number: text.replace(/\D/g, "") };
  const project = keys.find((k) => k.toUpperCase() === match[1].toUpperCase());
  return project ? { project, number: match[2] } : { number: match[2] };
}

export const uuid = () =>
  crypto.randomUUID?.() ??
  "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16),
  );

// Two units at most, and never a zero second unit: "1 h 5 min", "3 d", "41 min".
export const span = (seconds, compact = false) => {
  const units = [["d", 86400], ["h", 3600], ["min", 60], ["s", 1]];
  const parts = [];
  for (const [name, size] of units) {
    const n = Math.floor(seconds / size);
    if (n > 0 || (name === "s" && !parts.length)) parts.push(compact ? `${n}${name === "min" ? "m" : name}` : `${n} ${name}`);
    seconds -= n * size;
    if (parts.length === 2 || (parts.length === 1 && name === "min")) break;
  }
  return parts.join(" ");
};

// Dates arrive as ISO strings from the server or as millisecond numbers computed here.
const ms = (date) => (typeof date === "number" ? date : Date.parse(date));
// An age in one unit, for a place with room for a few characters: "36m", "2h", "4d".
export const minutesSpan = (m) => span(m * 60);
export const brief = (seconds) => span(Math.max(0, seconds), true).split(" ")[0];
export const ago = (date, now = Date.now(), compact = false) => (date ? `${span(Math.max(0, (now - ms(date)) / 1000), compact)} ago` : "never");
// One inbox queue row from status, in pipeline order: waiting and the oldest report's age, the running report, queued, promoted.
export const triageSummary = (row, now = Date.now()) => {
  if (!row.synchronized) return "not synchronized";
  return [`${row.untriaged} waiting`, row.oldestUntriagedAt && `oldest ${ago(row.oldestUntriagedAt, now)}`, row.running && `triaging ${row.running}`,
    row.queued && `${row.queued} queued`, row.promoted && `${row.promoted} promoted`].filter(Boolean).join(", ");
};
// An inbox's daily promotion limit: null is unlimited and 0 pauses promotion.
export const promotionLimit = (limit) => (limit == null ? "Unlimited" : limit === 0 ? "Paused" : `${limit} per day`);
export const until = (date, now = Date.now()) => {
  const s = (ms(date) - now) / 1000;
  return s > 0 ? `in ${span(s)}` : "now";
};
export const duration = (from, to = Date.now()) => (from ? span(Math.max(0, (ms(to) - ms(from)) / 1000)) : "");
export const clockTime = (date) => new Date(date).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
export const dayLabel = (date) => {
  const d = new Date(date),
    today = new Date();
  for (const [name, step] of [["Today", 0], ["Yesterday", -1], ["Tomorrow", 2]]) {
    today.setDate(today.getDate() + step);
    if (d.toDateString() === today.toDateString()) return name;
  }
  return d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
};

// A day and time inside a sentence: "today at 1:59 PM", "Wednesday, Nov 25 at 3:27 AM".
export const moment = (date) => `${dayLabel(date).replace(/^(Today|Yesterday|Tomorrow)$/, (day) => day.toLowerCase())} at ${clockTime(date)}`;
// An ISO time as the local value a datetime-local input takes.
export const localInput = (date) => (date ? new Date(ms(date) - new Date(date).getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : "");

export const STREAM_REASONS = /** @type {const} */ ({
  "provider-running": "working",
  "provider-disabled": "automatic starts off",
  "waiting-for-idle": "waiting for idle time",
  "quota-exhausted": "allowance exhausted",
  "quota-budget": "waiting for budget",
  "quota-reserve": "held by the quota reserve",
  "no-eligible-model": "no automatic model available",
  "difficulty-limit": "no tickets within difficulty limits",
  "label-limit": "label limits are full",
  "needs-classification": "tickets need difficulty labels",
  "no-eligible-ticket": "watching the queue",
  dispatched: "working",
  "would-dispatch": "ready to start",
});
export const streamReason = (reason) => STREAM_REASONS[reason] ?? (reason ? reason.replaceAll("-", " ") : "watching the queue");
// The words beside a code: a sentence cut to its first, or a bare reason code in words.
const saidShort = (reason = "") => /^[a-z]+(-[a-z]+)+$/.test(reason) ? streamReason(reason) : reason.split(/(?<=[.;])\s/)[0].replace(/[.;]$/, "");
/** @param {{ reason?: string }} hold */
const said = (hold) => saidShort(hold.reason);
/** @param {{ slot?: string }} hold */
const noSlot = (hold) => hold.slot ? `no free ${hold.slot} slot` : "no free slot";
// Every reason a ticket is not starting, by the code the scheduler writes beside its sentence, with the few words a row
// shows for it. The row keeps the full sentence as its tooltip and the ticket's own panel prints it. `said` is for a
// reason whose sentence names this ticket's own state, a tracker's words or an error.
export const HOLD_REASONS = /** @type {const} */ ({
  // The ticket itself.
  "ticket-not-found": "Ticket was not found in its project",
  "ticket-status": said,
  "ticket-owned": said,
  "ticket-archived": "Ticket is archived",
  "on-hold": said,
  "agent-work-off": said,
  "readiness-unconfirmed": "Kanvil has not confirmed readiness",
  "not-ready": said,
  "difficulty-missing": "needs a difficulty",
  "difficulty-conflict": "Conflicting difficulty labels",
  "project-not-included": "project not included",
  "ticket-unreadable": said,
  // What it waits behind.
  blocked: "waits on a blocker",
  umbrella: "has unfinished children",
  "queued-run": "Waits for its queued run",
  "epic-running": "Runs with its Epic",
  "epic-not-started": "Waits for its Epic to start",
  "epic-unreadable": said,
  // Earlier work: these are the artifact conflicts an owner can investigate.
  "existing-branch": "existing branch",
  "existing-pull-request": "existing pull request",
  "existing-thread": "existing T3 thread",
  "work-unverified": "earlier work unverified",
  // Models, slots and limits.
  "queue-held": "queue held",
  "no-model-for-difficulty": "no model for this difficulty",
  "model-not-configured": "model no longer configured",
  "slot-busy": noSlot,
  "label-limit": (/** @type {{ slot?: string }} */ hold) => hold.slot ? noSlot(hold) : "no free label slot",
  "quota-exhausted": "no allowance left",
  "codex-quota-exhausted": "no allowance left",
  "quota-budget": "over budget",
  "quota-reserve": "quota reserve",
  "waiting-for-idle": "waiting for idle",
  // Refusals of one start, named by its decision's reason.
  "provider-disabled": said,
  "provider-running": said,
  "personal-provider-running": said,
  "personal-provider-recently-active": said,
  "waiting-cap": said,
  "validation-cap": said,
  "no-ready-model": said,
  "no-eligible-ticket": said,
  "blocked-ticket-plan-required": said,
  "ticket-queued": said,
  "ticket-preparing": said,
  "ticket-changed-before-dispatch": said,
  "ticket-order-or-eligibility-changed": said,
  "provider-mapping-changed": said,
  "configuration-changed-before-dispatch": said,
  "gate-changed-before-dispatch": said,
  "job-resumed-before-dispatch": said,
  "plan-ticket-dismissed-before-dispatch": said,
  "plan-cancelled-before-dispatch": said,
  "disk-space-low": said,
  "disk-space-check-failed": said,
  // A start that threw, or ended for any other reason.
  "start-failed": said,
});
/** @typedef {keyof typeof HOLD_REASONS} HoldCode */
/** @type {(code: unknown) => code is HoldCode} */
export const isHoldCode = (code) => typeof code === "string" && Object.hasOwn(HOLD_REASONS, code);
const EARLIER_WORK = ["existing-branch", "existing-pull-request", "existing-thread", "work-unverified"];
// Rows saved before the scheduler wrote codes carry only its sentence. New reasons get a code above, not a pattern here.
const LEGACY_HOLDS = [
  [/^The selected model has no allowance left/, "quota-exhausted"],
  [/^Waiting for a free (.+) slot$/, "slot-busy"],
  [/^Existing Git branch references this ticket$/, "existing-branch"],
  [/^Existing open PR references this ticket$/, "existing-pull-request"],
  [/^Existing T3 thread or branch references this ticket$/, "existing-thread"],
  [/^Ticket or ancestor has an unfinished blocker or relation cycle$/, "blocked"],
  [/^Umbrella has unfinished children/, "umbrella"],
  [/^Its project is not included in Forge$/, "project-not-included"],
  [/^Ticket needs a native difficulty before dispatch$/, "difficulty-missing"],
  [/^No automatic model accepts this difficulty$/, "no-model-for-difficulty"],
  [/^The chosen model is no longer configured$/, "model-not-configured"],
  [/^Queued runs are held$/, "queue-held"],
  [/^Previous work could not be verified/, "work-unverified"],
  [/^Every eligible ticket is waiting for a free label slot$/, "label-limit"],
];
// A hold with its code: its own, a bare reason code's, or the one its saved sentence stands for.
function codedHold(itemOrNote) {
  const hold = typeof itemOrNote === "string" ? { reason: itemOrNote } : itemOrNote, reason = hold.reason ?? "";
  if (hold.code) return hold;
  if (isHoldCode(reason)) return { ...hold, code: reason };
  for (const [pattern, code] of LEGACY_HOLDS) { const m = pattern.exec(reason); if (m) return { ...hold, code, slot: m[1] }; }
  return hold;
}
// Why a ticket is not starting, in a few words for a row: a held row, a launch block, or a saved sentence.
export function holdNote(itemOrNote) {
  if (!itemOrNote) return itemOrNote;
  const hold = codedHold(itemOrNote), short = HOLD_REASONS[hold.code] ?? said;
  return typeof short === "string" ? short : short(hold);
}
// A plan ticket's note with its code. Undefined when nothing holds it.
export const planHold = (t) => t?.note ? { reason: t.note, ...t.noteHold } : undefined;
// What a run is for: its ticket's title. T3 names a Forge thread after the key, which every row already shows.
// Threads started before the rename are named `Factory: <key>`.
export const runTitle = (job) => job.title || (job.thread?.title && ![`Forge: ${job.label}`, `Factory: ${job.label}`].includes(job.thread.title) ? job.thread.title : "");

// What a dispatch decision started; the scheduler's journal and the web app say it the same way.
export const startedWork = (d) => d.ticket ?? (d.upstream ? `a review of ${d.upstream.name} ${d.upstream.candidate}` : d.repair ? `a repair of ${d.repair.workflow} run ${d.repair.runId}` : `discovery for ${d.project}`);

// One sentence for the last scheduler check.
export function decisionSentence(decision) {
  if (!decision) return "No check has run yet.";
  const d = decision;
  if (d.reason === "disabled") return "";
  if (d.reason === "error") return `The last check failed: ${d.message}`;
  if (d.reason === "dispatched") return `Started ${startedWork(d)} on ${d.model}.`;
  // Provider state is on the cards below; only the queue outcome is said here.
  return d.eligible ? `${d.eligible} ticket${d.eligible === 1 ? "" : "s"} eligible.` : "Nothing eligible to start.";
}

// The tables below are the only copies: the scheduler validates against their first columns and the web app shows the rest.
// `@type {const}` gives `src/` their literal types.
/**
 * The values of an option table, without their labels.
 * @template {string} T
 * @param {readonly (readonly [T, ...string[]])[]} options
 */
export const optionValues = (options) => options.map(([value]) => value);
// `concurrency` is the provider's key in the config, for its slots, quota and weekly reset.
export const PROVIDERS = /** @type {const} */ ([
  { driver: "claudeAgent", name: "Claude", concurrency: "claude", icon: "claude" },
  { driver: "codex", name: "Codex", concurrency: "codex", icon: "openai" },
  { driver: "antigravity", name: "Antigravity", concurrency: "antigravity", icon: "antigravity" },
]);
// A provider choice is one driver or several joined by commas in the order above; both read as names and one glyph.
const sentence = new Intl.ListFormat("en-GB");
export const providerName = (choice) => sentence.format((choice ?? "").split(",").map((driver) => PROVIDERS.find((p) => p.driver === driver)?.name ?? driver));
export const providerIcon = (choice) => choice?.includes(",") ? "versions" : PROVIDERS.find((p) => p.driver === choice)?.icon ?? "claude";
// The choice for a list of picked drivers; none, or any the catalog does not know, is Auto.
export const providerChoice = (drivers) => PROVIDERS.filter((p) => drivers.includes(p.driver)).map((p) => p.driver).join(",") || "auto";
export const providerOf = (job) =>
  job.providerDriver || (PROVIDERS.find((p) => p.driver === job.modelSelection?.instanceId)?.driver ?? "claudeAgent");

export const WINDOW_NAMES = { fiveHour: "Five-hour", weekly: "Weekly", fable: "Fable" };
// Easiest first.
export const DIFFICULTIES = /** @type {const} */ ([
  ["low", "Low"],
  ["med", "Medium"],
  ["high", "High"],
]);
// Most urgent first: [value, name, icon].
export const PRIORITIES = /** @type {const} */ ([["urgent", "Urgent", "alert"], ["high", "High", "arrowUp"], ["medium", "Medium", "dash"], ["low", "Low", "arrowDown"], ["none", "No priority", "circleSlash"]]);
// Why the owner closed a report; with confirmed feedback, the people following it are told.
export const CLOSE_REASONS = /** @type {const} */ ([["cannot_reproduce", "Can't reproduce"], ["out_of_scope", "Out of scope"], ["no_action", "Won't change"]]);
// A Cowtail urgency for one event type; off posts nothing.
// Each Forge event type (`cowtail.events`); the test button ignores them.
export const NOTIFICATIONS = /** @type {const} */ ([
  ["needsYou", "Run needs you", "A run is waiting for your answer."],
  ["failed", "Failures", "A launch or a dispatch failed."],
  ["providerAuth", "Provider sign-in", "Runs paused until you sign in again."],
  ["quotaHold", "Quota holds", "Queued work is waiting for quota."],
  ["noPr", "Finished without a PR", "A run ended without opening a PR."],
  ["finished", "Finished runs", "A run finished with PRs, or a chain or queued run finished."],
  ["epicCompleted", "Epic completed", "Forge finished all remaining work in an Epic."],
  ["intake", "New intake", "A report was triaged."],
  ["intakeProblems", "Intake problems", "A report failed triage or could not be promoted."],
  ["intakePromoted", "Intake promoted", "A report became a ticket."],
  ["intakeHeld", "Intake held", "Promotion reached its daily limit, or triage paused for quota."],
  ["intakeNeedsYou", "Intake needs you", "A report is waiting for you to decide whether it becomes a ticket."],
]);

export const DELIVERY_HINT = "Sent to Cowtail. Whenever lands in the inbox only. Today is bundled within 5 minutes and held during quiet hours. Now pushes at once and repeats every 10 minutes, up to 3 times, until handled.";
export const COWTAIL_DELIVERY = /** @type {const} */ ([["off", "Off"], ["whenever", "Whenever"], ["today", "Today"], ["now", "Now"]]);
// Thresholds a manual start may override; `true` (and older saved requests) means all of them.
export const OVERRIDES = /** @type {const} */ ([["idle", "Idle time", "clock"], ["reserve", "Quota reserve", "meter"], ["labels", "Label limits", "tag"], ["providers", "Provider limits", "versions"]]);
// What a dispatch request is doing, or why it ended without starting.
export function operationText(op) {
  const d = op.result?.data, p = op.progress;
  if (op.choiceHandled) return "Choice submitted; a new check is queued below.";
  if (op.state === "queued") return "Queued";
  if (op.state === "running") return p?.phase === "queued" ? "Queued at scheduler" : p?.phase === "checking" ? `Checking · ${p.stage}` : p?.phase === "launching" ? "Starting T3 run" : "Waiting for scheduler progress";
  return d?.reason === "dispatched" ? `Started ${d.ticket || "ticket"} with ${d.model}.` : [d?.skipped?.[0]?.reason || d?.message || d?.reason || "Check Forge status before retrying.", d?.answerProgress].filter(Boolean).join(" ");
}
// A completed named start with an identified ticket-level refusal. Missing tickets and failed investigations offer no action.
export function ticketRefusal(op) {
  const key = ticketKey(op.input?.ticket);
  if (op.state !== "done" || op.input?.reconcile || op.choiceHandled || !key) return;
  return op.result?.data?.skipped?.find((s) => (s.id || s.conflict === "artifacts") && ticketKey(s.key) === key);
}
// Why a running plan cannot launch a ticket. Older saved plans kept only the note for an artifact refusal.
export function planLaunchBlock(t, plan) {
  if (t.done || t.umbrella || plan?.dismissed?.includes(t.id)) return undefined;
  if (t.launchBlock) return t.launchBlock;
  const hold = planHold(t), code = hold && codedHold(hold).code;
  return EARLIER_WORK.includes(code) ? { code, reason: t.note, conflict: "artifacts" } : undefined;
}
// What earlier work was found, one line each.
export const evidenceLines = (e) => [
  ...new Set((e?.refs ?? []).map((ref) => ref.replace(/^refs\/(heads|remotes\/[^/]+)\//, ""))).values()].map((name) => ["Branch", name]).concat(
  e?.openPR ? [["Pull request", "open"]] : [], e?.threads?.length ? [["T3 threads", String(e.threads.length)]] : []);
export const overrideText = (value) => {
  const names = OVERRIDES.filter(([v]) => value === true || (Array.isArray(value) && value.includes(v))).map(([, name]) => name.toLowerCase());
  return names.length === OVERRIDES.length ? "Override limits" : names.length ? `Override ${names.join(", ")}` : "Respect limits";
};
export const difficultyLabel = (value) => DIFFICULTIES.find(([v]) => v === value)?.[1] ?? "High";

export const STATES = ["dispatching", "running", "waiting", "complete", "dismissed"];
export const STATE_LABELS = { dispatching: "Starting", running: "Running", waiting: "Needs you", complete: "Done", dismissed: "Settled", pending: "Pending", blocked: "Blocked", active: "In use", missing: "Missing path", "stale-registration": "Stale registration", review: "Needs review", unknown: "Unknown", primary: "Primary checkout", eligible: "Eligible", confirmed: "Confirmed", failed: "Failed", uncertain: "Uncertain", requested: "Requested" };
export const finishedAt = (job) => job.completedAt ?? job.dismissedAt ?? job.createdAt;
export const stateLabel = (state) => STATE_LABELS[state] ?? state;
export const TICKET_STATUSES = /** @type {const} */ ([["backlog", "Backlog"], ["todo", "To do"], ["in_progress", "In progress"], ["in_review", "In review"], ["done", "Done"], ["cancelled", "Cancelled"]]);
export const ticketStatusLabel = (status) => TICKET_STATUSES.find(([value]) => value === status)?.[1] ?? status;
// The four stops on a run's track, in order; a settled run also reaches the last stop.
export const STOPS = ["Queued", "Working", "Needs you", "Done"];
export const stopOf = (state) => ({ dispatching: 1, running: 2, waiting: 3, complete: 4, dismissed: 4 })[state] ?? 1;
export const toneOf = (state) => ({ dispatching: "on", running: "on", waiting: "attention", complete: "ok", dismissed: "", pending: "on", active: "on", eligible: "ok", confirmed: "ok", blocked: "attention", failed: "attention", uncertain: "attention", unknown: "attention", "stale-registration": "attention" })[state] ?? "";
export const isActive = (job) => ["running", "dispatching"].includes(job.state);
export const isOpen = (job) => !job.historyOnly && !["complete", "dismissed"].includes(job.state);
// A provider held back by its allowance: nothing starts on it until the window resets or the owner overrides.
export const QUOTA_HOLDS = /** @type {const} */ (["quota-exhausted", "quota-budget", "quota-reserve"]);
// The problems one source reports; an error saved without a list is one problem.
export const issueProblems = (error) => error.problems ?? [{ title: error.message, raw: [], subjects: [] }];
// What the Now page lists, by section. Needs you: waiting runs, inbox reports only the owner can move, background
// problems, requests that ended without starting, and tickets a running plan cannot launch. Working and CI: active runs, split on whether a pull request
// exists yet. Your queue: what the owner started that has not finished starting. Nothing else belongs on the page.
/** @param {{ jobs?: any[], plans?: any[], operations?: any[], reports?: any[], issues?: any[] }} sources */
export function nowSections({ jobs = [], plans = [], operations = [], reports = [], issues = [] }) {
  const listed = new Set(), problem = (source, href, p) => ({ kind: "problem", id: `problem-${source}-${p.op?.id ?? p.title}`, source, href, problem: p });
  const activePlans = plans.filter((p) => p.state === "active");
  const owned = new Set(jobs.filter(isOpen).map((j) => j.taskId));
  const blocked = new Map();
  for (const plan of activePlans) for (const ticket of [...plan.tickets, ...(plan.target ? [plan.target] : [])]) {
    const hold = planLaunchBlock(ticket, plan);
    if (hold && !owned.has(ticket.id)) {
      const existing = blocked.get(ticket.id);
      if (existing) existing.planIds.push(plan.id);
      else blocked.set(ticket.id, { kind: "blocked-ticket", id: `blocked-${ticket.id}`, ticket, hold, planIds: [plan.id] });
    }
  }
  const needs = [
    ...jobs.filter((j) => !j.historyOnly && j.state === "waiting").map((job) => ({ kind: "run", id: job.id, job })),
    ...blocked.values(),
    ...reports.filter((event) => event.data.stage === "owner").map((event) => ({ kind: "report", id: `report-${event.data.ticketId}`, event })),
    ...issues.flatMap((i) => issueProblems(i.error).map((p) => { if (p.op) listed.add(p.op.id); return problem(i.source, i.href, p); })),
  ];
  const pending = (op) => ["queued", "running"].includes(op.state);
  for (const op of operations) if (!pending(op) && !listed.has(op.id)) needs.push({ kind: "request", id: op.id, op });
  const active = jobs.filter((j) => !j.historyOnly && isActive(j)).map((job) => ({ kind: "run", id: job.id, job }));
  return {
    needs,
    working: active.filter((r) => !r.job.prUrls?.length),
    ci: active.filter((r) => r.job.prUrls?.length > 0),
    queue: [
      ...operations.filter(pending).map((op) => ({ kind: "request", id: op.id, op })),
      ...activePlans.map((plan) => ({ kind: plan.epic ? "epic" : "plan", id: plan.id, plan })),
    ],
  };
}

// T3 names a pending request in its own words; `user_input` and `user-input` are the forms a live run sends.
export const PENDING_KINDS = { approval: "waiting for an approval", question: "asked a question", input: "waiting for input", user_input: "waiting for your reply", "user-input": "waiting for your reply" };
// What a waiting run waits for: its pending request, else the reason Forge recorded.
export const waitingReason = (job) => job.thread?.pending ? PENDING_KINDS[job.thread.pending] ?? `waiting: ${job.thread.pending}` : job.reason;

export function safeLink(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? u.href : "";
  } catch {
    return "";
  }
}
export const milestoneFeeds = {
  "thread.needs_input": "Questions and approvals",
  "thread.input_resolved": "Input resolutions",
  "thread.run_settled": "Turn outcomes",
  "pr.watch_wake": "PR watch wakes",
};
export const trackerLink = (config, ...parts) =>
  safeLink(`${config.tracker.url}/${parts.map(encodeURIComponent).join("/")}`);
export const ticketLink = (config, job) => (job.taskId ? trackerLink(config, "projects", job.projectId, "tickets", job.taskId) : "");
export const projectLink = (config, trackerProjectId) => trackerLink(config, "projects", trackerProjectId);
export const repoLink = (repo) => safeLink(`https://github.com/${repo}`);
export const releaseLink = (repo, tag) => (tag ? safeLink(`https://github.com/${repo}/releases/tag/${tag}`) : "");
export const prLabel = (url) => {
  const m = url.match(/\/pull\/(\d+)$/);
  return m ? `PR #${m[1]}` : "PR";
};
export const threadLink = (job) => (job.threadId ? `/api/threads/${encodeURIComponent(job.threadId)}/open` : "");

export const projectOf = (config, job) => config.projects.find((p) => p.trackerProjectId === job.projectId);
// A quota reading can belong to a manual preset or predate a settings change.
export function modelStatus(preset, quota, reason) {
  if (!preset.automatic) return { text: "manual only" };
  const next = quota?.factoryRouting?.modelId === preset.id;
  return { next, text: reason ? streamReason(reason) : "not considered on the last check", working: reason === "provider-running" };
}
export const modelName = (config, job) => {
  const slug = job.modelSelection?.model;
  return slug ? (config.models.find((m) => m.model.model === slug)?.name ?? slug) : "Forge";
};

// A run's ticket key when the ticket is in one of Forge's projects, so the ticket panel can read it.
export const factoryTicket = (config, job) => {
  const key = ticketKey(job.label), project = projectOf(config, job);
  return !RUN_KINDS[job.kind] && project?.key && key.startsWith(`${project.key}-`) ? key : "";
};
// Runs that are not ticket runs: the short name on a run row and the long one on a run's page.
export const RUN_KINDS = { upstream: ["review", "Upstream review"], discovery: ["discovery", "Discovery run"], repair: ["repair", "CI repair"] };
export const byNewest = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt));
// The sorts a list offers: [name, icon]. `queue` is the list's own order, which every other sort keeps for ties.
export const ORDERS = {
  queue: ["Queue order", "checklist"], priority: ["Priority", "alert"], newest: ["Newest first", "arrowDown"], oldest: ["Oldest first", "arrowUp"], project: ["By project", "repo"],
  action: ["Next action, oldest first", "checklist"], repository: ["Repository", "repo"], branch: ["Branch", "pullRequest"],
  path: ["Path", "versions"], attempt: ["Last attempt", "clock"], size: ["Known size", "meter"],
};
const PRIORITY_RANK = optionValues(PRIORITIES);
const priorityRank = (priority) => { const rank = PRIORITY_RANK.indexOf(priority); return rank < 0 ? PRIORITY_RANK.length : rank; };
// A comparator for `order`; `of` maps a row to the ticket fields it sorts by (priority, createdAt).
export function orderBy(order, of = (row) => row) {
  if (order === "priority") return (a, b) => priorityRank(of(a).priority) - priorityRank(of(b).priority);
  if (order === "newest") return (a, b) => byNewest(of(a), of(b));
  if (order === "oldest") return (a, b) => byNewest(of(b), of(a));
  return () => 0;
}
// The Runs page's rows: history merged with live jobs by ID (live wins), each tab's count, and the tab's
// filtered, sorted list. Under Open, what waits on the owner comes first.
export function runsList(history, jobs, { state = "open", filters = {}, query = "", order = "newest" } = {}) {
  const byId = new Map((history ?? []).map((j) => [j.id, j]));
  for (const j of jobs) byId.set(j.id, j);
  const all = [...byId.values()];
  /** @type {Record<string, number>} */
  const counts = { open: 0, all: all.length, ...Object.fromEntries(STATES.map((s) => [s, 0])) };
  // A run archived while it waited no longer needs the owner: it counts as waiting only while it is open, as on Now.
  const inState = (j, s) => j.state === s && (s !== "waiting" || isOpen(j));
  for (const j of all) { if (inState(j, j.state)) counts[j.state] = (counts[j.state] ?? 0) + 1; if (isOpen(j)) counts.open++; }
  const sorted = orderBy(order), list = all.filter((j) =>
    (state === "all" || (state === "open" ? isOpen(j) : inState(j, state))) &&
    matchesRunFilters(j, filters, query) &&
    (!filters.providers?.length || filters.providers.includes(providerOf(j))),
  ).sort((a, b) => (state === "open" ? (b.state === "waiting") - (a.state === "waiting") : 0) || sorted(a, b));
  return { all, counts, list };
}

// Convert an input's string value to the configured type.
export const coerce = (kind, el) =>
  kind === "boolean"
    ? el.checked
    : kind === "number" || kind === "integer"
      ? Number(el.value)
      : kind === "list"
        ? el.value.split(",").map((s) => s.trim()).filter(Boolean)
        : kind === "datetime"
          ? new Date(el.value).toISOString()
          : el.value;

// True when a click on a <dialog> landed on its backdrop rather than its content.
export function isBackdropClick(event, dialog) {
  if (event.target !== dialog) return false;
  const b = dialog.getBoundingClientRect();
  return event.clientX < b.left || event.clientX > b.right || event.clientY < b.top || event.clientY > b.bottom;
}

// Fixed top-layer menu placement in the visible viewport, including a zoomed viewport's offsets.
// The menu is at least as wide as its trigger and grows to its widest option, within the viewport.
export function selectPosition(trigger, viewport, contentHeight, maxHeight = 280, contentWidth = 0) {
  const edge = 8, gap = 4;
  const left = (viewport.offsetLeft ?? 0) + edge, top = (viewport.offsetTop ?? 0) + edge;
  const right = left + viewport.width - edge * 2, bottom = top + viewport.height - edge * 2;
  const width = Math.min(Math.max(trigger.width, contentWidth), Math.max(0, right - left));
  const below = Math.max(0, bottom - trigger.bottom - gap), above = Math.max(0, trigger.top - gap - top);
  const desired = Math.min(maxHeight, contentHeight);
  const down = below >= desired || below >= above;
  const height = Math.min(desired, down ? below : above);
  return {
    left: Math.max(left, Math.min(trigger.left, right - width)),
    top: Math.max(top, Math.min(down ? trigger.bottom + gap : trigger.top - gap - height, bottom - height)),
    width,
    height,
  };
}

// GitHub repository names can start with a dot, but neither path segment can be . or ..
export const githubRepoPattern = /^[\w-][\w.-]*\/(?!\.{1,2}$)[\w.-]+$/;

export function repoFromDescription(description) {
  for (const [, repo] of (description ?? "").matchAll(/github\.com\/([^/\s,;)]+\/[^/\s,;)]+?)(?:\.git)?\.?(?=[\s,;)]|$)/g)) {
    if (githubRepoPattern.test(repo)) return repo;
  }
  return null;
}

// Guess owner/repo from a checkout path like /Users/me/git/owner/repo.
export const repoFromPath = (path) => {
  const parts = (path || "").split("/").filter(Boolean);
  const repo = parts.slice(-2).join("/");
  return parts.length >= 4 && githubRepoPattern.test(repo) ? repo : "";
};

// Move one item within a list, returning a new list.
export function moveItem(list, from, to) {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

export const formatBytes = n => n == null ? "Unknown" : `${(n / 1024 ** 3).toFixed(2)} GiB`;

// A finished HTTP request is not proof that its cleanup targets were removed.
export function cleanupOperationState(result) {
  const data = result?.data, outcomes = data?.outcomes ?? [];
  if (data?.state === "uncertain" || outcomes.some(o => o.state === "uncertain")) return "uncertain";
  if (result?.code || data?.state === "failed" || outcomes.some(o => o.state === "failed")) return "failed";
  if (data?.state === "pending" || outcomes.some(o => o.state === "pending" || o.state === "requested")) return "pending";
  return "done";
}

/** @typedef {{ group: "ready" | "attention" | "retrying" | "protected" | "gone", reason: string, action: "remove" | "inspect" | "force" | "thread" | "ticket" | "retry" | "none" }} CleanupNext */
/** @type {(group: CleanupNext["group"], reason: string, action: CleanupNext["action"]) => CleanupNext} */
const cleanupNext = (group, reason, action) => ({ group, reason, action });
const RECHECKED = cleanupNext("ready", "Rechecked with the current cleanup rules", "remove");
// Why a cleanup did not finish, by the code written beside its error. `row` is how a finished run's worktree shows when
// its own maintenance recorded the code, and `removal` how a refused removal does; without one it says the error itself.
// The first of several codes wins, so a refusal that can be answered comes before one that waits.
export const CLEANUP_CODES = /** @type {const} */ ({
  // Refusals under rules that no longer apply are retried by the next delete.
  "ignored-files": { row: cleanupNext("ready", "Finished run · ignored files are included", "remove"), removal: RECHECKED },
  "scan-limit": { row: cleanupNext("ready", "Finished run · retry with the current cleanup rules", "remove"), removal: RECHECKED },
  "one-owner-required": { row: cleanupNext("attention", "The last cleanup check needs attention", "inspect"), removal: RECHECKED },
  resumed: { row: cleanupNext("attention", "Work resumed after completion", "force"), removal: cleanupNext("attention", "Work resumed after completion", "force") },
  "local-changes": { row: cleanupNext("attention", "Tracked changes or untracked files remain", "thread"), removal: cleanupNext("attention", "Local changes would be lost", "force") },
  unmerged: { row: cleanupNext("attention", "Completion or merged work is not verified", "force"), removal: cleanupNext("attention", "Not merged into the release branch", "force") },
  "in-use": { row: cleanupNext("protected", "Work or a process is still using this folder", "thread"), removal: cleanupNext("protected", "An open terminal or process uses this folder", "inspect") },
  "command-stopping": { row: cleanupNext("retrying", "Waiting for leftover commands to finish", "retry") },
  "terminal-access": { row: cleanupNext("attention", "Previous cleanup could not read T3 terminals", "inspect") },
  "check-incomplete": { row: cleanupNext("ready", "Previous check could not finish; merge and local changes will be checked", "remove") },
  "access-unverified": { row: cleanupNext("attention", "Cleanup could not verify access or connectivity", "inspect") },
  "check-failed": { row: cleanupNext("attention", "The last cleanup check needs attention", "inspect") },
});
/** @typedef {keyof typeof CLEANUP_CODES} CleanupReasonCode */
/** @type {(codes: (CleanupReasonCode | undefined)[]) => CleanupReasonCode} */
export const firstCleanupCode = (codes) => /** @type {CleanupReasonCode[]} */ (Object.keys(CLEANUP_CODES)).find((code) => codes.includes(code)) ?? "check-failed";
// Text no code came with: a result saved before codes, or an error Forge does not write (Git, T3, the tracker, the
// network). An error Forge throws itself takes its code from `cleanupError`, not a pattern here.
/** @type {[RegExp, CleanupReasonCode][]} */
const CLEANUP_TEXT = [
  [/dirty or ignored/i, "ignored-files"],
  [/maxBuffer/i, "scan-limit"],
  [/requires one (?:Factory|Forge)-owned job/i, "one-owner-required"],
  [/resumed/i, "resumed"],
  [/tracked|dirty|workspace changes/i, "local-changes"],
  [/not (?:verified merged|part of the release|on the release branch)|PR is not merged|Unmerged work/i, "unmerged"],
  [/Command stop .*awaiting T3 confirmation/i, "command-stopping"],
  [/active (?:or|subagent)|running (?:a command|process)|still using|orphaned T3 run|terminals? (?:retain|has)/i, "in-use"],
  [/terminal:read/i, "terminal-access"],
  [/Ticket is no longer Done|(?:task|ticket) not found|Completion.*(?:missing|unavailable)|report.*missing|ENOENT|not a git repository|not assigned|fetch failed|ECONN|ETIMEDOUT/i, "check-incomplete"],
  [/authorization|scope|connect|unavailable/i, "access-unverified"],
];
/** @type {(text: string) => CleanupReasonCode} */
export const cleanupTextCode = (text) => CLEANUP_TEXT.find(([pattern]) => pattern.test(text))?.[1] ?? "check-failed";

/** @type {(outcome?: { state: string, message: string, code?: CleanupReasonCode, physicalRemoval?: boolean } | null) => CleanupNext | null} */
export function cleanupOutcomePresentation(outcome) {
  if (!outcome) return null;
  if (outcome.state === "failed") {
    const known = CLEANUP_CODES[outcome.code ?? cleanupTextCode(outcome.message)];
    return known && "removal" in known ? known.removal : cleanupNext("attention", `Removal failed: ${outcome.message}`, "inspect");
  }
  if (outcome.state === "uncertain") return cleanupNext("attention", "Removal result is not confirmed", "inspect");
  if (outcome.state === "pending") return cleanupNext("retrying", "Cleanup advanced, but the worktree is still present", "retry");
  if (outcome.state === "confirmed") return typeof outcome.physicalRemoval === "boolean" ? cleanupNext("gone", outcome.physicalRemoval ? "Removal verified" : "Already absent; records finalized", "none") : cleanupNext("attention", "Removal was reported without verified absence", "inspect");
  return null;
}

export function cleanupMatches(item, filters = {}) {
  return (!filters.repository || item.repository === filters.repository) && (!filters.ownership || item.ownership === filters.ownership) && (!filters.state || item.state === filters.state) &&
    (!filters.query || JSON.stringify([item.path, item.branch, item.repository, item.jobs, item.bindings, item.lastOutcome]).toLowerCase().includes(filters.query.toLowerCase()));
}

// Keep known results visible while a slower inventory refresh is still showing an older scan.
export function projectCleanupResults(data, operations, filters = {}) {
  if (!data) return data;
  const observed = Date.parse(data.resultsCheckedAt ?? data.checkedAt ?? "");
  const patches = new Map();
  let staleResults = false;
  for (const op of operations) {
    const at = op.result?.data?.updatedAt ?? op.completedAt ?? op.createdAt;
    if (!at || Date.parse(at) <= observed) continue;
    for (const outcome of op.result?.data?.outcomes ?? []) {
      const target = (op.cleanupTargets ?? op.input.targets ?? []).find(t => t.path === outcome.path);
      if (target && cleanupOutcomePresentation(outcome)) { patches.set(`${target.projectId}:${target.path}`, { outcome, at, id: op.id }); staleResults = true; }
    }
  }
  const groups = { ...data.groups }, items = [];
  for (const item of data.items) {
    const patch = patches.get(`${item.projectId}:${item.path}`);
    if (!patch || item.lastOutcome?.actionId === patch.id && item.lastOutcome.state === patch.outcome.state) { items.push(item); continue; }
    const next = cleanupOutcomePresentation(patch.outcome);
    const updated = { ...item, next, state: next.group === "gone" ? "complete" : next.group === "retrying" ? "pending" : "blocked", lastOutcome: { ...patch.outcome, actionId: patch.id, updatedAt: patch.at }, ...(next.group === "gone" ? { present: false, registered: false } : {}) };
    if (item.next?.group && cleanupMatches(item, filters)) groups[item.next.group] = Math.max(0, (groups[item.next.group] ?? 0) - 1);
    if (cleanupMatches(updated, filters)) { groups[next.group] = (groups[next.group] ?? 0) + 1; items.push(updated); }
  }
  return { ...data, groups, items, staleResults };
}

export function cleanupResultSummary(operations) {
  const targets = new Map();
  for (const op of operations) for (const target of op.cleanupTargets ?? op.input.targets ?? []) {
    const outcome = op.result?.data?.outcomes?.find(o => o.path === target.path);
    const state = outcome?.state ?? (["queued", "running"].includes(op.state) ? op.state : cleanupOperationState(op.result));
    targets.set(`${target.projectId}:${target.path}`, { state, physicalRemoval: outcome?.physicalRemoval });
  }
  const results = [...targets.values()], count = predicate => results.filter(predicate).length;
  return { total: results.length, processed: count(o => !["queued", "running"].includes(o.state)), removed: count(o => o.state === "confirmed" && o.physicalRemoval === true), absent: count(o => o.state === "confirmed" && o.physicalRemoval === false), failed: count(o => o.state === "failed"), pending: count(o => o.state === "pending"), uncertain: count(o => o.state === "uncertain" || o.state === "confirmed" && typeof o.physicalRemoval !== "boolean"), cancelled: count(o => o.state === "cancelled") };
}
