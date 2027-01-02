// Synthetic data, actual queue component and dispatch store. No live dispatches.
import { finishConfirmation } from "../../web/lib/confirmation.js";
import { settle, until, openSearch, checkPageHead, tickRenders, checkTickRendersTimesOnly } from "./search.js";
import { html, render } from "../../web/lib/h.js";
import "../../web/lib/theme.js";
import { applyState, operations, status, history, config, providers as catalog, setSessionProvider, setSessionModel, setSessionOverrides, startRun, clock, projectUse } from "../../web/lib/store.js";
import { requestedSections } from "../../web/lib/state.js";
import { Operations, UpNext } from "../../web/components/Rows.js";
import { openRun } from "../../web/components/StartControls.js";
import { Runs } from "../../web/views/Runs.js";
import { Queue } from "../../web/views/Queue.js";
import { navigate, visitTab, route, ticketPanel, openTicket, closeTicket, epicPanel, closeEpic } from "../../web/lib/router.js";
import { TicketPanel } from "../../web/views/TicketPanel.js";
import { PlanEditor } from "../../web/components/QueueShell.js";
// Up next and Epics are on the Queue page, run history on Runs; the fixture shows whichever the address names.
const Views = () => html`${route.value.page === "/queue" ? html`<${Queue} />` : html`<${Runs} />`}<${PlanEditor} />`;
import { Confirmation } from "../../web/ui/index.js";

const root = document.querySelector("#root");
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const ticket = (n, modelId = "preset-sol") => ({ id: `t${n}`, key: `APP-${n}`, title: `Queued ticket ${n}`, projectId: "p", difficulty: "med", priority: n === 1 ? "high" : "medium", labelRank: 0, modelId, model: modelId ? "Sol" : null });
const state = {
  config: { enabled: false, tracker: { kind: "kanvil", url: "https://tracker.example", workspaceId: "w" }, models: [{ id: "preset-sol", name: "Sol", model: { instanceId: "codex", model: "sol" } }], projects: [{ trackerProjectId: "p", name: "Example", priorityLabels: ["agent-compat"] }] },
  status: { jobs: [], upNext: { at: new Date().toISOString(), tickets: [ticket(1), ticket(2), ticket(3, null)], held: [] } },
};
let calls = [], release;
function button(n) { return root.querySelector(`[aria-label="Run APP-${n} now"]`); }
async function show(limit = 5) {
  operations.value = [];
  applyState(state, true);
  render(html`<${Operations} /><${UpNext} limit=${limit} />`, root);
  await settle();
}
async function run() {
  for (const limit of [5, Infinity]) {
    calls = [];
    const held = new Promise(resolve => { release = resolve; });
    window.fetch = async (url, init) => {
      if (url !== "/api/dispatch") return Response.json(state);
      const input = JSON.parse(init.body), id = init.headers["Idempotency-Key"];
      calls.push({ input, id });
      if (input.ticket === "APP-1") await held;
      return Response.json({ id, input, state: "done", result: { data: { reason: "quota-exhausted" } } });
    };
    await show(limit);
    assert(button(1), "queue row exposes Run now");
    assert(button(1).textContent.trim() === "" && button(1).querySelector(".icon-play"), "Run now is an icon-only play button");
    assert(!button(1).closest("a"), "Run now is separate from the tracker link");
    const href = location.href;
    const first = button(1);
    try {
      first.click();
      finishConfirmation(false);
      assert(!operations.value.length, "declining the override leaves the ticket unqueued");
      first.click();
      finishConfirmation(true);
      await settle();
      assert(!button(1), "starting request replaces the clicked queue row");
      assert(root.querySelectorAll('.operation').length === 1, "one request row represents the starting ticket");
      first.click();
      assert(!button(2).disabled, "other tickets remain usable");
      button(2).click(); finishConfirmation(true);
      await settle();
      assert(calls.length === 1, "checks serialize and double clicks do not resend");
      assert(JSON.stringify(calls[0].input) === JSON.stringify({ ticket: "APP-1", model: "auto", overrideLimits: true }), "Run now chooses the model at dispatch with the named ticket and override");
      assert(location.href === href, "Run now does not navigate");
    } finally { release(); }
    await until(() => operations.value.every(op => op.state === "done")); await settle();
    assert(calls.length === 2 && calls[1].input.ticket === "APP-2", "later request drains");
    assert(calls[0].id !== calls[1].id, "each row has its own idempotency key");
    assert(!button(1).disabled, "refused request can be retried");
    assert(root.querySelector(".operation")?.textContent.includes("quota-exhausted"), "existing request rows expose refusal feedback");
    assert(!button(3).disabled, "missing predicted model does not prevent automatic dispatch");
    button(3).click(); finishConfirmation(true);
    await settle();
    assert(calls[2]?.input.ticket === "APP-3" && calls[2].input.model === "auto", "a row without a predicted model dispatches automatically");
    status.value = { ...state.status, upNext: { ...state.status.upNext, tickets: [ticket(1), { ...ticket(2), modelId: "removed", model: "Retired model" }, ticket(3, null)] } };
    await settle();
    assert(!button(2).disabled, "a removed predicted model does not prevent automatic dispatch");
    button(2).click(); finishConfirmation(true);
    await settle();
    assert(calls[3]?.input.ticket === "APP-2" && calls[3].input.model === "auto", "stale model metadata is never pinned to a request");
    operations.value = [{ id: "unknown", input: { ticket: "app-1" }, state: "uncertain" }];
    await settle();
    assert(!button(1), "uncertain request replaces its queue row regardless of key casing");
    operations.value = [];
    status.value = { ...state.status, jobs: [{ taskId: "t1", state: "running" }] };
    await settle();
    assert(!button(1), "an open run replaces a stale queue row");
    status.value = { ...state.status, plans: [{ state: "active", target: { id: "t1" } }] };
    await settle();
    assert(!button(1), "an active chain replaces its target before the target has a job");
    assert(!button(2).disabled, "an active chain leaves other tickets available");
    status.value = { ...state.status, plans: [{ state: "cancelled", target: { id: "t1" } }] };
    await settle();
    assert(!button(1).disabled, "a cancelled chain does not hold its target");
    const b = button(2).getBoundingClientRect();
    assert(b.left >= 0 && b.right <= innerWidth && b.height >= (matchMedia("(pointer: coarse)").matches ? 44 : 32), "action fits viewport with usable target");
    assert(document.documentElement.scrollWidth <= innerWidth, "queue has no horizontal overflow");
  }
  await layout();
  await show();
  return { passed: true, viewport: [innerWidth, innerHeight], contexts: ["deck", "runs"] };
}
async function layout() {
  for (const limit of [5, Infinity]) {
    await show(limit);
    const rows = [...root.querySelectorAll(".next")];
    assert(rows.map(row => row.querySelector(".key").textContent).join() === "APP-1,APP-2,APP-3", "queue order is preserved");
    assert(root.querySelector("summary small").textContent === "3", "queue total is retained");
    assert(!rows.some(row => row.querySelector(".rank")), "queue order needs no row numbers");
    assert(!rows.some(row => /Sol|no automatic model/.test(row.textContent)), "queue omits predicted models");
    assert(rows[0].querySelector(".meta-project").textContent === "Example", "project sits beside the ticket");
    assert(rows[0].querySelector(".meta-project .project-icon").getBoundingClientRect().width === 16, "the project's icon shows at every width");
    assert(rows[0].querySelector('.tag[data-tip^="Priority"]').textContent === "Priority: high" && rows[0].querySelector('.tag[data-tip^="Priority"] .icon-arrowUp') && rows[0].querySelector('.tag[data-tip^="Difficulty"]').textContent === "Difficulty: med" && rows[0].querySelector('.tag[data-tip^="Difficulty"] .bars[data-n="2"]'), "priority carries an arrow and difficulty its bars, so they say which field they are");
    assert(rows.every(row => {
      const link = row.querySelector(".next-ticket");
      return row.querySelector(".row-body").getBoundingClientRect().left === link.getBoundingClientRect().left + parseFloat(getComputedStyle(link).paddingLeft);
    }), "ticket text uses the former rank column");
    assert(document.documentElement.scrollWidth <= innerWidth, "compact queue fits the viewport");
  }
  return { passed: true, viewport: [innerWidth, innerHeight], contexts: ["deck", "runs"] };
}
const filterState = {
  config: { ...state.config, projects: [{ trackerProjectId: "p", key: "APP", name: "Alpha" }, { trackerProjectId: "q", key: "WEB", name: "Beta" }, { trackerProjectId: "empty", key: "EMPTY", name: "Empty" }] },
  status: { jobs: [], upNext: { at: new Date().toISOString(), tickets: [
    { ...ticket(1), title: "Fix uploads", labels: ["bug", "web"], difficulty: "med", priority: "high" },
    { ...ticket(2), projectId: "q", key: "WEB-2", labels: ["bug"], difficulty: "low", priority: "low" },
    { ...ticket(3), labels: ["web"], difficulty: "high", priority: "urgent" },
  ], held: [
    { key: "APP-4", projectId: "p", title: "Held upload", labels: ["bug", "web"], difficulty: "med", priority: "high", reason: "Already owned" },
    { key: "WEB-5", projectId: "q", labels: ["bug"], difficulty: "low", priority: "low", reason: "Needs classification" },
  ] } },
};
// One start for every run: rows that each read the clock change order when a millisecond passes between them.
const runsStarted = new Date().toISOString();
const runFixture = (id, projectId, labels, difficulty, priority, providerDriver = "codex") => ({ id, kind: "ticket", label: `APP-${id}`, projectId, labels, difficulty, priority, providerDriver, state: "running", createdAt: runsStarted, prUrls: [] });
const filterJobs = [runFixture("1", "p", ["bug", "web"], "med", "high"), runFixture("2", "q", ["bug"], "low", "low", "claudeAgent"), runFixture("old", "p")];
async function showProjects() {
  const oldFetch = window.fetch;
  window.fetch = (url, init) => url === "/api/history" ? Promise.resolve(Response.json(filterJobs)) : oldFetch(url, init);
  operations.value = [];
  projectUse.value = {};
  history.value = filterJobs;
  applyState({ ...filterState, status: { ...filterState.status, jobs: filterJobs } }, true);
  navigate("/queue", true);
  render(null, root);
  render(html`<${Views} /><${Confirmation} />`, root);
  await settle();
  window.fetch = oldFetch;
}
const queueKeys = () => [...root.querySelectorAll(".next .key")].map(e => e.textContent).join();
const heldKeys = () => [...root.querySelectorAll(".held .key")].map(e => e.textContent).join();
// A list with a sort keeps its filter panel mounted while closed, so an open panel is the one in the top layer.
const dialog = () => document.querySelector('.popover[aria-label="Filters"]:popover-open');
const picker = (group) => dialog().querySelector(`[role="combobox"][aria-label^="${group}:"]`);
// The names a dropdown facet offers right now; opens it if needed and leaves it open.
async function choicesOf(group) {
  const button = picker(group);
  if (button.getAttribute("aria-expanded") !== "true") { button.click(); await settle(); }
  return [...document.getElementById(button.getAttribute("aria-controls")).children].map(li => li.textContent).join();
}
// A button is found by its accessible name: every action is an icon button, so only a dialog's submit carries words.
const byText = (selector, text, scope = root) => [...scope.querySelectorAll(selector)].find(e => (e.getAttribute("aria-label") ?? e.textContent.trim()) === text || e.textContent.trim() === text);
const filterButton = () => root.querySelector('[aria-label^="Filter runs"]');
async function openFilters() {
  assert(filterButton(), "Runs exposes a Filter button");
  if (!dialog()) { filterButton().click(); await settle(); }
  assert(dialog(), "the Filter button opens the filter popover");
}
// Buttons toggle directly; dropdown facets open their picker if needed and leave it open like a user mid-pick.
async function pickFilter(group, name) {
  const row = dialog().querySelector(`[role="group"][aria-label="${group}"]`);
  if (row) { [...row.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent.trim()) === name).click(); await settle(); return; }
  const button = picker(group);
  if (button.getAttribute("aria-expanded") !== "true") { button.click(); await settle(); }
  byText('[role="option"]', name, document.getElementById(button.getAttribute("aria-controls"))).click();
  await settle();
}
async function closeFilters() { if (dialog()) { filterButton().click(); await settle(); } assert(!dialog(), "the filter popover closes"); }
async function clearFilters() { byText("button", "Clear all filters", dialog()).click(); await settle(); }
// Project choices lead with this browser's recent picks, then the projects with the most rows. A pick never moves the open list.
async function projectOrder() {
  const oldUrl = location.href;
  try {
    await showProjects();
    await openFilters();
    assert(await choicesOf("Project") === "Alpha,Beta,Empty", "unpicked projects are ordered by their rows in the list");
    await pickFilter("Project", "Empty");
    assert(await choicesOf("Project") === "Alpha,Beta,Empty", "picking a project leaves the open list in place");
    await closeFilters();
    await openFilters();
    assert(await choicesOf("Project") === "Empty,Alpha,Beta", "the recently picked project leads when the filter reopens");
    await clearFilters();
    await closeFilters();
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { projectUse.value = {}; window.history.replaceState(null, "", oldUrl); }
}
async function runProjects() {
  setSessionProvider("auto"); setSessionOverrides(["labels"]);
  const oldFetch = window.fetch, oldUrl = location.href;
  const dispatches = [];
  window.fetch = async (url, init) => {
    if (url === "/api/history") return Response.json(filterJobs);
    if (url === "/api/dispatch") {
      const input = JSON.parse(init.body), id = init.headers["Idempotency-Key"];
      dispatches.push(input);
      return Response.json({ id, input, state: "done", result: { data: { reason: "quota-exhausted" } } });
    }
    return Response.json({ ...filterState, status: status.value });
  };
  try {
    await showProjects();
    assert(queueKeys() === "APP-1,WEB-2,APP-3", "all projects preserve scheduler order");
    assert([...root.querySelectorAll(".next .tag-label")].map(e => e.textContent).join() === "bug,web,bug,web", "queue rows show their tracker labels");
    assert(root.querySelector(".held .tag-label"), "held rows show their tracker labels");
    assert([...root.querySelectorAll(".held-group")].every(group => group.querySelector(".held-reason").textContent && group.querySelector(".held .held-ticket .key").textContent), "held rows sit under their reason and name their ticket");
    await openFilters();
    assert(!dialog().querySelector('[aria-label="Provider"]'), "queue does not filter predicted providers");
    await pickFilter("Project", "Alpha");
    assert(queueKeys() === "APP-1,APP-3", `Project Alpha must show only its queue tickets; got ${queueKeys()}`);
    assert(await choicesOf("Tags") === "bug,web", "tag choices come from the chosen projects");
    assert(heldKeys() === "APP-4", "held tickets follow project filtering");
    assert(root.querySelector("summary small").textContent === "2", "queue count follows filters");
    await pickFilter("Project", "Beta");
    assert(queueKeys() === "APP-1,WEB-2,APP-3", "multiple projects use OR");
    await pickFilter("Project", "Beta");
    await pickFilter("Tags", "bug");
    await pickFilter("Tags", "web");
    assert(queueKeys() === "APP-1,APP-3", "tag OR matches either selected label");
    assert(await choicesOf("Project") === "Alpha,Beta", "project choices come from the chosen tags");
    byText('[role="radio"]', "ALL", dialog()).click(); await settle();
    assert(queueKeys() === "APP-1", "tag AND requires all selected labels");
    assert(await choicesOf("Project") === "Alpha", "project choices follow the tag match mode");
    await pickFilter("Difficulty", "Medium");
    await pickFilter("Priority", "High");
    assert(queueKeys() === "APP-1" && heldKeys() === "APP-4", "categories combine for queue and held tickets");
    assert(picker("Tags").textContent === "bug +1", "the tag picker summarises its picks");
    assert(dialog().querySelectorAll('[aria-pressed="true"]').length === 2, "difficulty and priority buttons show their state");
    byText("button", "Clear tags", dialog()).click(); await settle();
    assert(picker("Tags").textContent === "Any" && dialog().querySelectorAll('[aria-pressed="true"]').length === 2, "the tag clear button empties only tags");
    assert(await choicesOf("Without") === "bug,web", "excluded tags offer the same catalog as tags");
    await pickFilter("Without", "web");
    assert(queueKeys() === "" && heldKeys() === "", "an excluded tag hides queue and held rows that carry it");
    assert(filterButton().textContent.trim() === "4", "excluded tags count as their own active category");
    await pickFilter("Without", "web"); await pickFilter("Without", "bug");
    assert(queueKeys() === "" && heldKeys() === "", "any excluded tag hides a row");
    await pickFilter("Tags", "web");
    assert(queueKeys() === "" && picker("Tags").textContent === "web", "exclusion wins over an include match");
    byText("button", "Clear tags", dialog()).click(); await settle();
    assert(picker("Tags").textContent === "Any" && picker("Without").textContent === "None" && queueKeys() === "APP-1" && heldKeys() === "APP-4", "the tag clear button empties both tag pickers and nothing else");
    await pickFilter("Tags", "bug"); await pickFilter("Tags", "web");
    byText('[role="radio"]', "ALL", dialog()).click(); await settle();
    await closeFilters();
    assert(filterButton().textContent.trim() === "4", "button reports active categories");
    status.value = { ...status.value, upNext: { ...status.value.upNext, tickets: [...filterState.status.upNext.tickets, { ...filterState.status.upNext.tickets[0], id: "t6", key: "APP-6" }] } };
    await settle();
    assert(queueKeys() === "APP-1,APP-6", "live updates retain filters and order");
    const search = await openSearch();
    search.value = "uploads"; search.dispatchEvent(new Event("input", { bubbles: true })); await settle();
    assert(queueKeys() === "APP-1,APP-6", "queue search matches titles");
    search.value = "APP-6"; search.dispatchEvent(new Event("input", { bubbles: true })); await settle();
    assert(queueKeys() === "APP-6", "queue search matches ticket keys");
    button(6).click(); await settle();
    assert(JSON.stringify(dispatches[0]) === JSON.stringify({ ticket: "APP-6", model: "auto", overrideLimits: ["labels"] }), "filtered Run now captures header overrides");
    search.value = "APP-4"; search.dispatchEvent(new Event("input", { bubbles: true })); await settle();
    assert(queueKeys() === "" && heldKeys() === "APP-4", "search can match only a held ticket");
    assert(!root.textContent.includes("No tickets match."), "matching held tickets must not be described as no matches");
    search.value = ""; search.dispatchEvent(new Event("input", { bubbles: true })); await settle();
    // Run history is its own page with its own filters.
    navigate("/runs", true); await settle();
    await openFilters();
    await pickFilter("Tags", "bug"); await pickFilter("Tags", "web");
    byText('[role="radio"]', "ALL", dialog()).click(); await settle();
    await closeFilters();
    assert(root.querySelectorAll(".next").length === 1, "ordinary runs use the same metadata filters");
    assert([...root.querySelectorAll(".next .tag-label")].map(e => e.textContent).join() === "bug,web", "run rows show their tracker labels");
    await openFilters();
    assert(dialog().querySelector('[role="group"][aria-label="Provider"] .icon'), "recorded runs filter by provider with icon buttons");
    await clearFilters();
    await closeFilters();
    assert(root.querySelectorAll(".next").length === 3, "legacy runs stay visible with no metadata filters");
    await openFilters();
    await pickFilter("Provider", "Claude");
    await closeFilters();
    assert(root.querySelectorAll(".next").length === 1, "provider filters actual recorded runs");
    navigate("/queue", true); await settle();
    await openFilters();
    await pickFilter("Project", "Empty");
    assert(queueKeys() === "" && heldKeys() === "" && root.textContent.includes("No tickets match."), "no matching project has an empty result");
    await clearFilters();
    await closeFilters();
    assert(queueKeys() === "APP-1,WEB-2,APP-3,APP-6", "clear restores the complete ordered queue");
    assert(document.documentElement.scrollWidth <= innerWidth, "Runs fits the viewport");
    await openFilters();
    const bounds = dialog().getBoundingClientRect();
    assert(bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight, "filter popover fits the viewport");
    status.value = { ...status.value, upNext: { ...status.value.upNext, tickets: [{ ...filterState.status.upNext.tickets[0], labels: Array.from({ length: 50 }, (_, i) => `scope-${i}`) }] } };
    await settle();
    await pickFilter("Tags", "scope-49");
    const menu = document.getElementById(picker("Tags").getAttribute("aria-controls")).getBoundingClientRect();
    assert(menu.right <= innerWidth && menu.bottom <= innerHeight, "a large tag catalog scrolls inside its menu");
    await clearFilters();
    await closeFilters();
    return { passed: true, viewport: [innerWidth, innerHeight], filters: ["project", "tags OR/AND", "without tags", "difficulty", "priority", "search", "provider on runs"] };
  } finally { window.fetch = oldFetch; window.history.replaceState(null, "", oldUrl); }
}
async function progress() {
  await show();
  operations.value = [
    { id: 'queued', input: { ticket: 'APP-1', model: 'auto' }, state: 'running', progress: { phase: 'queued', stage: 'queued' } },
    { id: 'checking', input: { ticket: 'APP-2', model: 'auto' }, state: 'running', progress: { phase: 'checking', stage: 't3.rpc.provider, kanvil.get_task' } },
    { id: 'expired', input: { ticket: 'APP-3', model: 'auto' }, state: 'done', result: { data: { notLaunched: true, reason: 'manual-deadline-exceeded', message: 'Not launched: manual request deadline exceeded during kanvil.connect' } } },
    { id: 'old', input: { ticket: 'APP-4', model: 'auto' }, state: 'running' },
  ];
  await settle();
  const rows = [...root.querySelectorAll('.operation')];
  assert(rows[0].textContent.includes('Queued at scheduler'), 'accepted request identifies scheduler queue wait');
  assert(rows[1].textContent.includes('t3.rpc.provider, kanvil.get_task'), 'checking row names held integrations');
  assert(rows[2].textContent.includes('Not launched') && !rows[2].querySelector('.spinner'), 'deadline outcome is terminal');
  assert(rows[3].textContent.includes('Waiting for scheduler progress'), 'older records do not claim checking without progress');
  assert(document.documentElement.scrollWidth <= innerWidth, 'request states fit the viewport');
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
async function runsControls() {
  calls = [];
  setSessionProvider("auto"); setSessionOverrides(["labels"]);
  let releaseCatalog; const catalogRead = new Promise(resolve => { releaseCatalog = resolve; });
  window.fetch = async (url, init) => {
    if (url === "/api/history") return Response.json(filterJobs);
    // A preset on a custom instance: only T3's catalog says it is Codex.
    if (url === "/api/models") return catalogRead.then(() => Response.json({ providers: [{ instanceId: "work-codex", driver: "codex" }] }));
    if (url === "/api/dispatch") {
      const input = JSON.parse(init.body), id = init.headers["Idempotency-Key"];
      calls.push(input);
      return Response.json({ id, input, state: "done", result: { data: { reason: "quota-exhausted" } } });
    }
    return Response.json({ ...filterState, status: status.value });
  };
  await showProjects();
  catalog.value = [];
  config.value = { ...config.value, models: [...config.value.models, { id: "preset-work", name: "Work", model: { instanceId: "work-codex", model: "work" } }] };
  const providers = () => root.querySelector('[role="group"][aria-label="Start provider"]');
  const limits = () => [...root.querySelectorAll('[role="group"][aria-label="Override limits"] button')];
  assert(providers(), "Runs exposes the shared Start provider header");
  assert(limits().length === 4, "Runs exposes all shared override choices");
  const model = () => root.querySelector('[role="combobox"][aria-label^="Start model"]');
  assert(!model(), "Auto offers no model choice");
  // Until T3's catalog arrives, a custom instance belongs to no provider rather than to Claude.
  [...providers().querySelectorAll('button')].find(b => b.getAttribute("aria-label") === "Claude").click(); await settle();
  assert(!model(), "an unmapped instance is not offered under Claude");
  [...providers().querySelectorAll('button')].find(b => b.getAttribute("aria-label") === "Auto").click(); await settle();
  button(1).click(); await settle();
  assert(JSON.stringify(calls[0]) === JSON.stringify({ ticket: "APP-1", model: "auto", overrideLimits: ["labels"] }), "Auto captures selected overrides");
  [...providers().querySelectorAll('button')].find(b => b.getAttribute("aria-label") === "Codex").click(); await settle();
  root.querySelector('[aria-label="Run WEB-2 now"]').click(); await settle();
  assert(calls[1]?.provider === "codex" && calls[1]?.overrideLimits.join() === "labels", "provider and selected overrides reach queue dispatch");
  // A provider offers its own presets; a chosen preset is sent in place of the provider.
  assert(model()?.getAttribute("aria-label") === "Start model: Auto", "a provider offers a model choice, Auto by default");
  releaseCatalog();
  await until(() => catalog.value.length, "choosing a provider loads the catalog"); await settle();
  model().click(); await settle();
  assert([...root.querySelectorAll('[role="option"]')].map(o => o.textContent.trim()).join() === "Auto,Sol,Work", "the model choice lists the provider's presets, custom instances included");
  [...root.querySelectorAll('[role="option"]')].find(o => o.textContent.trim() === "Sol").click(); await settle();
  root.querySelector('[aria-label="Run APP-3 now"]').click(); await settle();
  assert(JSON.stringify(calls[2]) === JSON.stringify({ ticket: "APP-3", model: "preset-sol", overrideLimits: ["labels"] }), `the chosen model reaches dispatch: ${JSON.stringify(calls[2])}`);
  [...providers().querySelectorAll('button')].find(b => b.getAttribute("aria-label") === "Claude").click(); await settle();
  assert(!model(), "a provider without presets offers no model choice");
  operations.value = [{ id: "pending", input: { ticket: "APP-1" }, state: "uncertain" }]; await settle();
  assert(!button(1), "pending duplicate leaves the queue with header choices");
  assert(queueKeys() === "WEB-2,APP-3", "remaining tickets preserve scheduler order");
  assert(heldKeys() === "APP-4,WEB-5", "held rows remain visible");
  assert(document.documentElement.scrollWidth <= innerWidth, "Runs controls fit viewport");
  operations.value = []; setSessionProvider("auto"); setSessionModel("auto"); setSessionOverrides(["idle", "reserve", "labels"]);
  return { passed: true };
}
async function showRuns() {
  await showProjects();
  navigate("/runs", true); await settle();
}
async function runsHistory() {
  await showRuns();
  const rows = () => [...root.querySelectorAll('.next')];
  assert(rows().length === 3, "run history uses the shared ticket-list rows");
  assert(!root.querySelector('a a'), "run rows never nest links");
  assert(rows()[0].querySelector('.next-ticket').getAttribute('href') === '/runs/1', "primary row opens run details");
  assert(rows()[0].textContent.includes('Running'), "run state remains visible");
  const group = root.querySelector('[role="radiogroup"][aria-label="Start order"]');
  assert(group, "history reuses the shared order control");
  const old = { ...filterJobs[0], id: "archive", state: "complete", createdAt: "2020-01-01T00:00:00Z" };
  history.value = [old, ...filterJobs];
  status.value = { ...status.value, jobs: filterJobs.map((j, i) => ({ ...j, createdAt: `2026-01-0${i + 1}T00:00:00Z`, threadId: `thread-${j.id}`, thread: { title: `Work for ${j.label}` }, prUrls: i === 0 ? ['https://github.com/example/repo/pull/1'] : [] })) };
  await settle();
  assert(rows()[0].querySelector('.key').textContent === 'APP-old', "newest run starts first");
  group.querySelector('[aria-label="Oldest first"]').click(); await settle();
  assert(rows()[0].querySelector('.key').textContent === 'APP-1', "oldest order uses live timestamps over history");
  assert(rows()[0].textContent.includes('Work for APP-1'), "thread title identifies run work");
  assert(root.querySelector('[href="https://github.com/example/repo/pull/1"]'), "PR link is retained");
  assert(root.querySelector('[href="/api/threads/thread-1/open"]'), "T3 session link is available");
  if (innerWidth <= 900) {
    const selector = '.popover[aria-label="More actions for APP-1"]';
    root.querySelector('[aria-label="More actions for APP-1"]').click();
    await until(() => document.querySelector(selector + ":popover-open"), "phone menu opens");
    assert(document.querySelector(selector).querySelector('[aria-label="Open APP-1 in T3 Code"]'), "phone menu exposes the session link");
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await until(() => !document.querySelector(selector), "phone menu closes with Escape");
  }
  status.value = { ...status.value, jobs: Array.from({ length: 40 }, (_, i) => ({ ...filterJobs[0], id: `live-${i}`, label: `APP-${i + 10}`, state: i === 0 ? 'waiting' : 'running', reason: i === 0 ? 'Review the implementation result before continuing' : '', threadId: `thread-${i}`, thread: { title: 'A realistic run title with enough detail to wrap on a phone' } })) };
  await settle();
  assert(rows().length === 43 && root.textContent.includes('Review the implementation result before continuing'), "live additions and waiting reasons remain visible alongside history");
  assert(document.documentElement.scrollWidth <= innerWidth, "run history fits viewport");
  return { passed: true };
}
async function runsHeader() {
  await showProjects();
  // The list's own head: on Runs the selected run beside it has a head too, and that one changes with the selection.
  const bounds = () => [...(root.querySelector('.runs-list') ?? root).querySelectorAll('.page-head h1, .page-head [aria-label="Start provider"], .page-head [aria-label="Override limits"], .page-head [aria-label^="Filter runs"], [aria-label="State"], [aria-label="Queue view"]')].map(el => {
    const { x, y, height } = el.getBoundingClientRect();
    return [x, y, height];
  });
  const before = bounds();
  // The toolbar can change actions, but each Queue destination must keep the same hit area.
  const tabs = () => [...root.querySelector('[aria-label="Queue view"]').querySelectorAll('button')];
  const tabBoxes = () => tabs().map(tab => {
    const { x, y, width, height } = tab.getBoundingClientRect();
    return [x, y, width, height, tab.querySelector("small").getBoundingClientRect().y];
  });
  const initial = tabBoxes();
  for (const index of [1, 2, 3, 0]) {
    tabs()[index].click(); await settle();
    const strip = tabs()[0].parentElement;
    assert(strip.scrollWidth <= strip.clientWidth + 1 && strip.scrollLeft === 0, "all four Queue destinations stay visible");
    assert(JSON.stringify(tabBoxes()) === JSON.stringify(initial), `Queue tabs keep their geometry on ${tabs()[index].textContent}`);
    if (index < 2) assert(JSON.stringify(bounds()) === JSON.stringify(before), `Queue header stays in place on ${tabs()[index].textContent}`);
  }
  navigate("/runs", true); await settle();
  const runTabs = [...root.querySelector('[aria-label="State"]').querySelectorAll('button')], runsBefore = bounds();
  for (const tab of [...runTabs.slice(1), runTabs[0]]) {
    tab.click(); await settle();
    assert(JSON.stringify(bounds()) === JSON.stringify(runsBefore), `Runs header stays in place on ${tab.textContent}`);
  }
  navigate("/queue", true); await settle();
  assert(!root.querySelector('[aria-label="Start order"]'), "the queue is in scheduler order and offers no sort");
  assert(document.documentElement.scrollWidth <= innerWidth, "stable toolbar fits the viewport");
  return { passed: true };
}
async function queueTransitions() {
  await showProjects();
  const op = { id: 'transition', input: { ticket: 'app-1', model: 'auto' }, state: 'queued' };
  for (const state of ['queued', 'running', 'uncertain']) {
    operations.value = [{ ...op, state }]; await settle();
    assert(queueKeys() === 'WEB-2,APP-3', `${state} request replaces only its queue ticket`);
    assert(root.querySelectorAll('.operation').length === 1, `${state} request remains visible`);
    assert(root.querySelector('summary small').textContent === '2', 'visible queue count follows removed ticket');
  }
  for (const state of ['done', 'error']) {
    operations.value = [{ ...op, state, result: { data: { reason: 'quota-exhausted' } } }]; await settle();
    assert(button(1) && !button(1).disabled, `${state} refusal restores retry availability`);
    assert(root.querySelector('.operation').textContent.includes('quota-exhausted'), 'terminal feedback remains visible');
  }
  operations.value = [];
  for (const state of ['dispatching', 'running', 'waiting']) {
    status.value = { ...filterState.status, jobs: [{ taskId: 't1', ticketKey: 'APP-1', state }, { taskId: 'held-id', ticketKey: 'APP-4', state }, { kind: 'upstream', taskId: null, state }] };
    await settle();
    assert(queueKeys() === 'WEB-2,APP-3' && heldKeys() === 'WEB-5', `${state} job replaces stale ready and held rows without hiding unrelated tickets`);
  }
  const plan = { id: 'plan', tickets: [], target: { id: 'held-id', key: 'APP-4', title: 'Held upload', blockedBy: [] } };
  status.value = { ...filterState.status, plans: [{ ...plan, state: 'active' }] }; await settle();
  assert(heldKeys() === 'WEB-5', 'active target chain replaces a stale held row by ticket key');
  status.value = { ...filterState.status, plans: [{ ...plan, state: 'cancelled' }] }; await settle();
  assert(queueKeys() === 'APP-1,WEB-2,APP-3' && heldKeys() === 'APP-4,WEB-5', 'settled jobs and cancelled chains restore queue snapshot');
  await showQueued();
  const queuedSections = () => [...root.querySelectorAll('.fold > summary')].filter(h => h.textContent.startsWith('Your queue'));
  assert(queuedSections().length === 1 && queuedSections()[0].querySelector('small').textContent === '2', 'queued runs share one counted section');
  assert(root.querySelector('.chain-row').textContent.includes('APP-1') && root.querySelector('.chain-row').textContent.includes('no free app slot') && root.querySelector('.chain-row .meta-detail').dataset.tip === 'Waiting for a free app slot', 'a queued single run names its ticket and its waiting reason in a few words');
  assert(queueKeys() === 'APP-3', 'the plans replace the stale queue rows');
  assert(root.querySelectorAll('.chain-row').length === 2, 'each run reuses the shared plan row');
  const menus = () => [...root.querySelectorAll('.queued-run .next-more button')];
  assert(!root.querySelector('.queued .next-secondary'), 'Your queue puts secondary actions under the three-dot menu at every width');
  assert(menus().length === 2 && root.querySelectorAll('.queued-run button[aria-label^="Start "]').length === 2, 'each queued run has its own start-now and three-dot menu actions');
  // Change provider and model from the three-dot menu. APP-1 starts pinned to Sol (a Codex preset).
  menus()[0].click(); await settle();
  const firstMenu = root.querySelector('.next-menu:popover-open');
  assert(firstMenu && firstMenu.querySelector('button[aria-label="Change provider for APP-1"]') && firstMenu.querySelector('button[aria-label="Cancel queued run"]') && !firstMenu.querySelector('button[aria-label="Move APP-1 to the top"]'), 'the first row menu offers Change provider and Cancel without Move to the top');
  firstMenu.querySelector('button[aria-label="Change provider for APP-1"]').click(); await settle();
  const providerDialog = () => [...document.querySelectorAll('dialog[open]')].find(d => d.textContent.includes('Change provider for APP-1'));
  assert(providerDialog(), 'Change provider opens its dialog');
  assert(providerDialog().querySelector('[aria-label="Codex"][aria-pressed="true"]'), 'a plan pinned to Sol selects its provider');
  const modelCombo = () => providerDialog().querySelector('[role="combobox"][aria-label^="Model"]');
  assert(modelCombo()?.textContent.trim() === 'Sol', 'the Model picker appears once a provider is selected and shows the current model');
  const saveProvider = () => byText('button', 'Save', providerDialog());
  assert(saveProvider().disabled, 'Save stays disabled until provider or model changes');
  providerDialog().querySelector('[aria-label="Provider"] [aria-label="Auto"]').click(); await settle();
  assert(!modelCombo() && !saveProvider().disabled, 'Auto hides the Model picker and enables Save');
  providerDialog().querySelector('[aria-label="Provider"] [aria-label="Codex"]').click(); await settle();
  assert(modelCombo()?.textContent.trim() === 'Auto' && !saveProvider().disabled, 'selecting Codex reveals its Model picker defaulted to Auto');
  const oldFetch = window.fetch, cancelled = [], providerPosts = [];
  window.fetch = async (url, init) => {
    if (url === '/api/plans/queued-run/provider') {
      const body = JSON.parse(init.body);
      providerPosts.push(body);
      const next = status.value.plans.map(p => p.id === 'queued-run' ? { ...p, model: body.model ?? 'auto', provider: body.provider === 'auto' ? undefined : body.provider } : p);
      status.value = { ...status.value, plans: next };
      return Response.json({ ok: true });
    }
    if (url === '/api/plans/queued-run/cancel') { cancelled.push(url); return Response.json({ ok: true }); }
    return Response.json({ ...filterState, status: status.value });
  };
  try {
    saveProvider().click();
    await until(() => providerPosts.length);
    await settle();
    assert(providerPosts.length === 1 && JSON.stringify(providerPosts[0]) === JSON.stringify({ model: 'auto', provider: 'codex' }), 'saving a provider posts auto model with that provider');
    assert(!document.querySelector('dialog[open]'), 'the provider dialog closes after saving');
    assert(root.querySelector('.queued-run .chain-row').textContent.includes('Codex'), 'the queued run shows its updated provider');
    // Reopen and switch to a specific model preset under the selected provider.
    menus()[0].click(); await settle();
    root.querySelector('.next-menu:popover-open button[aria-label="Change provider for APP-1"]').click(); await settle();
    modelCombo().click(); await settle();
    byText('[role="option"]', 'Sol', providerDialog()).click(); await settle();
    assert(!saveProvider().disabled, 'picking a model enables Save');
    saveProvider().click();
    await until(() => providerPosts.length === 2);
    await settle();
    assert(JSON.stringify(providerPosts[1]) === JSON.stringify({ model: 'preset-sol' }), 'saving a specific model posts that model ID');
    assert(root.querySelector('.queued-run .chain-row').textContent.includes('Sol'), 'the queued run shows its updated model');
    // Second row's menu also includes Move to the top.
    menus()[1].click(); await settle();
    const secondMenu = root.querySelector('.next-menu:popover-open');
    assert(secondMenu && secondMenu.querySelector('button[aria-label="Move WEB-2 to the top"]') && secondMenu.querySelector('button[aria-label="Change provider for WEB-2"]') && secondMenu.querySelector('button[aria-label="Cancel queued run"]'), 'later rows include Move to the top, Change provider and Cancel in their menu');
    menus()[1].click(); await settle();
    // Cancel from the three-dot menu.
    menus()[0].click(); await settle();
    root.querySelector('.next-menu:popover-open button[aria-label="Cancel queued run"]').click(); await settle();
    assert(document.querySelector('dialog[open]')?.textContent.includes('Cancel the queued run for APP-1?'), 'cancellation identifies the saved request');
    window.fetch = async (url) => {
      if (url === '/api/plans/queued-run/cancel') { cancelled.push(url); return Response.json({ ok: true }); }
      return Response.json({ ...filterState, status: { ...filterState.status, plans: [] } });
    };
    [...document.querySelector('dialog[open]').querySelectorAll('button')].find(button => button.textContent === 'Cancel queued run').click();
    await until(() => button(1)); await settle();
    assert(cancelled.length === 1 && button(1), 'cancel posts the saved plan ID and restores the ticket row');
  } finally { window.fetch = oldFetch; }
  return { passed: true };
}
// Search, the shared filters and the sort carry across the Queue views; the Session facet stays with Sessions.
const filterChips = () => [...root.querySelectorAll(".filter-chips button")].map(b => b.textContent.trim()).join();
const sortChoice = () => dialog().querySelector('[role="radio"][aria-checked="true"][aria-label]')?.getAttribute("aria-label");
async function queueViews() {
  const oldUrl = location.href;
  const sortBy = (name) => { const choice = byText('[role="radio"]', name, dialog()); assert(choice, `the Queue offers the ${name} sort`); choice.click(); return settle(); };
  try {
    await showProjects();
    await openFilters();
    await pickFilter("Project", "Alpha");
    await closeFilters();
    stateTab("Epics").click(); await settle();
    assert(new URLSearchParams(location.search).getAll("projects").join() === "p" && filterChips() === "Alpha", `a filter carries to the next view: ${location.search}`);
    stateTab("Up next").click(); await settle();
    await openFilters();
    await sortBy("Priority");
    assert(queueKeys() === "APP-3,APP-1", `Priority sorts Up next, scheduler order breaking ties: ${queueKeys()}`);
    await sortBy("Queue order");
    assert(queueKeys() === "APP-1,APP-3", "Queue order restores the scheduler's order");
    await sortBy("Priority");
    await closeFilters();
    for (const view of ["Epics", "Sessions", "Reports", "Inbox", "Up next"]) {
      stateTab(view).click(); await settle();
      const params = new URLSearchParams(location.search);
      assert(params.getAll("projects").join() === "p" && params.get("order") === "priority", `${view} keeps the filter and sort in its address: ${location.search}`);
      assert(filterChips() === "Alpha", `${view} shows the carried filter: ${filterChips()}`);
      await openFilters();
      assert(sortChoice() === "Priority", `${view} offers the carried sort: ${sortChoice()}`);
      await closeFilters();
    }
    assert(queueKeys() === "APP-3,APP-1", `Up next keeps its filter and sort after a round trip: ${queueKeys()}`);
    stateTab("Sessions").click(); await settle();
    window.history.replaceState(null, "", `${location.pathname}${location.search}&sessions=thread-1`);
    stateTab("Up next").click(); await settle();
    assert(!new URLSearchParams(location.search).has("sessions"), "the Session facet stays with Sessions");
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { window.history.replaceState(null, "", oldUrl); }
}
// Tickets in an Epic stay off Up next, Sessions and Reports until the filter's Epic tickets choice is on. The choice is
// in the address, carries between those views, shows as a removable chip, and the Epics view does not offer it.
const epicSwitch = () => dialog()?.querySelector('input[role="switch"][aria-label="Include Epic tickets"]');
// Up next and Sessions with Epic members among their rows; returns the state so a check can change it.
async function showEpicMembers() {
  const now = new Date().toISOString();
  const sessionRow = (taskId, key, epicId) => ({ taskId, projectId: "p", project: "Alpha", key, number: Number(key.split("-")[1]), title: `Session ${key}`, priority: "medium", status: "todo", labels: [], difficulty: "med", createdAt: now, refreshedAt: now, refreshError: null, sources: [{ threadId: `thread-${taskId}`, messageId: "m", title: "Plan", at: now }], unavailable: null, epicId });
  const upNext = filterState.status.upNext;
  const epicState = { ...filterState, status: { ...filterState.status, jobs: [], upNext: { ...upNext,
    tickets: [...upNext.tickets, { ...ticket(6), title: "In an Epic", labels: ["epic-only"], epicId: "launch" }],
    held: [...upNext.held, { key: "APP-7", projectId: "p", title: "Held Epic member", labels: [], priority: "low", reason: "Waits for its Epic to start", epicId: "launch" }] },
    sessionTickets: { at: now, error: null, rows: [sessionRow("s8", "APP-8", "launch"), sessionRow("s9", "APP-9", null)] } } };
  window.fetch = (url) => Promise.resolve(Response.json(url === "/api/history" ? [] : epicState));
  operations.value = []; history.value = [];
  applyState(epicState, true);
  navigate("/queue", true);
  render(null, root); render(html`<${Views} />`, root); await settle();
  return { epicState, sessionRow };
}
async function epicMembers() {
  const oldUrl = location.href, oldFetch = window.fetch, shown = () => queueKeys().split(",");
  try {
    const { epicState, sessionRow } = await showEpicMembers();
    assert(!shown().includes("APP-6") && !heldKeys().includes("APP-7") && shown().includes("APP-1"), `Up next hides Epic members by default: ${queueKeys()} / ${heldKeys()}`);
    assert(!filterChips() && !filterButton().getAttribute("aria-label").includes("active"), "hiding Epic members is the default, not an active filter");
    await openFilters();
    assert(epicSwitch() && !epicSwitch().checked, "the filter offers Epic tickets, off");
    assert(!(await choicesOf("Tags")).includes("epic-only"), "a tag only hidden Epic members carry is not a choice");
    epicSwitch().click(); await settle();
    assert((await choicesOf("Tags")).includes("epic-only"), "once Epic members show, their tags are choices");
    assert(shown().includes("APP-6") && heldKeys().includes("APP-7"), `the switch shows ready and held Epic members: ${queueKeys()} / ${heldKeys()}`);
    assert(new URLSearchParams(location.search).get("epicTickets") === "show", `the choice is in the address: ${location.search}`);
    await closeFilters();
    assert(filterChips() === "Include Epic tickets" && filterButton().getAttribute("aria-label").endsWith("1 active"), `the choice is an active filter with a chip: ${filterChips()}`);
    stateTab("Sessions").click(); await settle();
    assert(shown().includes("APP-8") && shown().includes("APP-9") && filterChips() === "Include Epic tickets", `Sessions keeps the choice: ${queueKeys()}`);
    root.querySelector(".filter-chips button").click(); await settle();
    assert(!shown().includes("APP-8") && shown().includes("APP-9") && !new URLSearchParams(location.search).has("epicTickets"), `removing the chip hides Epic members again: ${queueKeys()}`);
    epicState.status.sessionTickets = { ...epicState.status.sessionTickets, rows: [sessionRow("s8", "APP-8", "launch")] };
    applyState(epicState, true); await settle();
    assert(root.textContent.includes("No session tickets match."), "a list of only Epic members says nothing matches");
    stateTab("Epics").click(); await settle();
    await openFilters();
    assert(!epicSwitch(), "the Epics view does not offer the choice");
    await closeFilters();
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { window.fetch = oldFetch; window.history.replaceState(null, "", oldUrl); }
}
// Each tab's number is what its view shows, so opening a tab never changes it.
const TAB_NAMES = ["Up next", "Epics", "Sessions", "Reports", "Inbox"];
const tabCounts = () => TAB_NAMES.map(name => stateTab(name).querySelector("small")?.textContent ?? "none").join();
async function countTabs() {
  const oldUrl = location.href, oldFetch = window.fetch;
  try {
    const { epicState, sessionRow } = await showEpicMembers();
    assert(requestedSections().join() === "upNext", `unfiltered Queue requests only Up next: ${requestedSections()}`);
    const at = new Date().toISOString(), { status } = epicState;
    const report = (t) => ({ ...t, automationReady: true, labels: ["from-user-report"] });
    const inboxReport = (n, projectId) => ({ id: 0, time: at, kind: "triage", text: `PIN-${n} waiting for triage`, data: { ticket: `PIN-${n}`, ticketId: `r${n}`, inboxId: "pin", projectId, stage: "working", outcome: "waiting" } });
    const sessionTickets = { at, error: null, rows: [sessionRow("s8", "APP-8", "launch"), sessionRow("s9", "APP-9", null), { ...sessionRow("s10", "WEB-10", null), projectId: "q" }] };
    Object.assign(status, { sessionTickets,
      upNext: { ...status.upNext, tickets: status.upNext.tickets.map(t => ["WEB-2", "APP-6"].includes(t.key) ? report(t) : t) },
      epics: [["launch", "p"], ["other", "q"]].map(([id, projectId]) => ({ id, title: `Epic ${id}`, restrictedCount: 0, planId: null, startBlock: null, tickets: [epicTicket(20, { id: `${id}-1`, projectId })] })),
      triageReports: [inboxReport(1, "p"), inboxReport(2, "q")] });
    status.queueCounts = { next: 3, epics: 2, sessions: 2, reports: 1, inbox: 2 };
    applyState({ ...epicState, status: { ...status, epics: undefined, sessionTickets: { total: 3 } } }, true);
    await settle();
    assert(tabCounts() === "3,2,2,1,2", `core counts before opening other tabs: ${tabCounts()}`);
    navigate("/queue?projects=p", true); await settle();
    assert(tabCounts() === "2,1,1,0,1", `filters fetch the other tabs' rows: ${tabCounts()}`);
    for (const [address, expected] of [["/queue", "3,2,2,1,2"], ["/queue?epicTickets=show", "4,2,3,2,2"], ["/queue?projects=p", "2,1,1,0,1"], ["/queue?q=APP-9", "0,0,1,0,0"]]) {
      navigate(address, true); await settle();
      assert(tabCounts() === expected, `${address} counts what each tab would show: ${tabCounts()}, not ${expected}`);
      for (const name of [...TAB_NAMES.slice(1), "Up next"]) {
        stateTab(name).click(); await settle();
        assert(tabCounts() === expected, `opening ${name} from ${address} changes no count: ${tabCounts()}, not ${expected}`);
      }
    }
    navigate("/queue?origin=sessions&sessions=thread-s9", true); await settle();
    assert(tabCounts() === "3,2,1,1,2", `the Session facet narrows Sessions alone: ${tabCounts()}`);
    stateTab("Up next").click(); await settle();
    assert(tabCounts() === "3,2,1,1,2", `Sessions counts the facet its tab reopens with: ${tabCounts()}`);
    status.sessionTickets = { at, error: null, total: 3 };
    applyState(epicState, true); await settle();
    assert(tabCounts() === "3,2,–,1,2", `Sessions has no number until its rows arrive: ${tabCounts()}`);
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { window.fetch = oldFetch; window.history.replaceState(null, "", oldUrl); }
}
// A reload keeps each list as it was left: a tab's last address and a view's own state. The runner reloads the page
// between keepViews and keptViews, so only what the browser stored can carry them.
const runsState = () => [...root.querySelectorAll('[role="radiogroup"][aria-label="State"] [role="radio"]')];
async function keepViews() {
  const fixtureUrl = location.href;
  try {
    await showProjects();
    await openFilters();
    await pickFilter("Project", "Alpha");
    await closeFilters();
    visitTab("/runs"); await settle();
    runsState().find(b => b.textContent.startsWith("Finished")).click(); await settle();
    return { passed: true };
  } finally { window.history.replaceState(null, "", fixtureUrl); }
}
async function keptViews() {
  const fixtureUrl = location.href;
  try {
    history.value = filterJobs;
    applyState({ ...filterState, status: { ...filterState.status, jobs: filterJobs } }, true);
    navigate("/runs", true);
    render(html`<${Views} />`, root);
    await settle();
    const selected = runsState().find(b => b.getAttribute("aria-checked") === "true");
    assert(selected?.textContent.startsWith("Finished"), `Runs reopens on the state it was left on: ${selected?.textContent}`);
    visitTab("/queue"); await settle();
    assert(new URLSearchParams(location.search).getAll("projects").join() === "p" && filterChips() === "Alpha", `the Queue tab reopens with its filter: ${location.search}`);
    return { passed: true };
  } finally { window.history.replaceState(null, "", fixtureUrl); }
}
async function phoneHeader() { await showProjects(); return checkPageHead(); }
// The real Runs page on its Epics tab: start, block, run, cancel, search and filter, with synthetic status.
const epicTicket = (n, extra = {}) => ({ id: `e${n}`, key: `APP-${n}`, title: `Epic ticket ${n}`, projectId: "p", priority: "medium", difficulty: "med", labels: [], blockedBy: [], done: false, runnable: true, automationReady: true, ...extra });
const notIncluded = "Epic Paused has unfinished tickets in projects Forge does not run: OTHER-5 (Other).";
const cannotRead = "Epic Hidden has 2 tickets in projects Forge cannot read.";
const epicRows = () => [
  { id: "launch", title: "Launch", restrictedCount: 0, planId: null, startBlock: null, tickets: [
    epicTicket(1, { labels: ["bug"], priority: "high" }),
    epicTicket(2, { blockedBy: ["e1"] }),
    epicTicket(3, { outside: true }),
    epicTicket(4),
  ] },
  { id: "paused", title: "Paused", restrictedCount: 0, planId: null, startBlock: { reason: "epic-project-not-included", message: notIncluded, tickets: [{ key: "OTHER-5", project: "Other" }], restrictedCount: 0 }, tickets: [epicTicket(5, { key: "OTHER-5", projectId: "other", runnable: false }), epicTicket(6, { hold: "Ticket is on hold: waiting on legal" })] },
  { id: "hidden", title: "Hidden", restrictedCount: 2, planId: null, startBlock: { reason: "epic-restricted-tickets", message: cannotRead, tickets: [], restrictedCount: 2 }, tickets: [] },
  { id: "moving", title: "Moving", restrictedCount: 2, planId: "moving-plan", startBlock: { reason: "epic-already-running", message: "Epic Moving is already running." }, tickets: [] },
];
const epicPlans = () => [
  { id: "moving-old", state: "cancelled", model: "auto", overrideLimits: true, createdAt: "2026-01-01T00:00:00Z", finishedAt: new Date().toISOString(), epic: { id: "moving", title: "Moving" }, tickets: [epicTicket(7)] },
  { id: "over-old", state: "cancelled", model: "auto", overrideLimits: true, createdAt: "2026-01-01T00:00:00Z", finishedAt: new Date().toISOString(), epic: { id: "over", title: "Shipped" }, tickets: [epicTicket(11)] },
  { id: "launch-old", state: "done", model: "auto", overrideLimits: true, createdAt: "2026-01-01T00:00:00Z", finishedAt: new Date().toISOString(), epic: { id: "launch", title: "Launch" }, tickets: [epicTicket(1, { done: true })] },
  { id: "moving-plan", state: "active", createdAt: "2026-01-02T00:00:00Z", model: "preset-sol", overrideLimits: ["labels"], epic: { id: "moving", title: "Moving", restrictedCount: 2 }, tickets: [epicTicket(7, { done: true }), epicTicket(8), epicTicket(9, { blockedBy: ["e8"], automationReady: false, readiness: { ready: false, reasons: [{ code: "automation_disabled", message: "Automation is off for this ticket" }] } }), epicTicket(10, { outside: true, note: "Waiting for a free Codex slot" })] },
  { id: "over-plan", state: "done", createdAt: "2026-01-02T00:00:00Z", model: "auto", overrideLimits: true, finishedAt: new Date().toISOString(), epic: { id: "over", title: "Shipped" }, tickets: [epicTicket(11, { done: true })] },
  { id: "stopped-plan", state: "cancelled", model: "auto", overrideLimits: true, finishedAt: new Date().toISOString(), epic: { id: "stopped", title: "Stopped" }, tickets: [epicTicket(12, { done: true }), epicTicket(13)] },
  { id: "chain", state: "active", model: "auto", overrideLimits: true, tickets: [epicTicket(14)], target: epicTicket(15, { blockedBy: ["e14"] }) },
];
const epicsStatus = (extra = {}) => ({ ...filterState.status, jobs: [], epics: epicRows(), plans: epicPlans(), ...extra });
// `extra` replaces parts of the status, so a screenshot can show any state.
async function showEpics(extra, filters = "") {
  const oldFetch = window.fetch;
  window.fetch = (url, init) => url === "/api/history" ? Promise.resolve(Response.json([])) : oldFetch(url, init);
  operations.value = [];
  history.value = [];
  applyState({ ...filterState, status: epicsStatus(extra) }, true);
  navigate(`/queue?view=epics${filters}`, true);
  render(null, root);
  render(html`<${Views} /><${TicketPanel} /><${Confirmation} />`, root);
  await settle();
  window.fetch = oldFetch;
}
const epicTitleOf = (row) => row.querySelector(".next-wrap .row-body > span").firstChild.textContent;
const epicSection = (title) => [...root.querySelectorAll(".epic")].find(row => epicTitleOf(row) === title);
const epicTitles = () => [...root.querySelectorAll(".epic")].map(epicTitleOf).join();
const epicTag = (title) => epicSection(title).querySelector(".next-wrap .tag").textContent;
const epicIssue = (title) => epicSection(title).querySelector(".next-wrap .epic-issue")?.getAttribute("data-tip");
const epicCount = (title) => epicSection(title).querySelector(".epic-progress")?.textContent;
const epicKeys = (title) => [...epicSection(title).querySelectorAll(".chain-row .key")].map(e => e.textContent).join();
const stateTab = (name) => [...root.querySelectorAll('[aria-label="Queue view"] [role="radio"]')].find(b => b.textContent.startsWith(name));
const runEpic = (title) => epicSection(title).querySelector('button.epic-run');
const epicToggle = (title) => epicSection(title).querySelector("button.next-toggle");
async function setEpicOpen(title, open) {
  if ((epicToggle(title).getAttribute("aria-expanded") === "true") !== open) { epicToggle(title).click(); await settle(); }
}
async function epicSearch(value) {
  const input = await openSearch();
  input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); await settle();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await settle();
}
// The Epic side panel: the title opens it, its controls act on that Epic, and its tickets open over it.
async function epicPanelTest() {
  setSessionProvider("auto"); setSessionOverrides(["labels"]);
  const oldFetch = window.fetch, oldUrl = location.href, posts = [], dispatches = [];
  let epicDescription = "Shared Epic outcome.", epicFailure = false, epicAssignee = "Epic owner", epicLabels = ["app", "web", "relay", "ci"], heldEpic, releaseEpic, epicReads = 0;
  window.fetch = async (url, init) => {
    if (url === "/api/history") return Response.json([]);
    if (url === "/api/dispatch") { const input = JSON.parse(init.body); dispatches.push(input); return Response.json({ id: init.headers["Idempotency-Key"], input, state: "done", result: { data: { reason: "dispatched" } } }); }
    if (url.startsWith?.("/api/plans/")) { posts.push([url, JSON.parse(init.body)]); return Response.json({ ok: true }); }
    if (url.startsWith?.("/api/tickets/")) return Response.json({ message: "Ticket not found" }, { status: 404 });
    if (url.startsWith?.("/api/epics/")) {
      epicReads++;
      if (heldEpic) await heldEpic;
      if (epicFailure) return Response.json({ message: "Could not read the Epic" }, { status: 502 });
      const id = url.split("/").at(-1), titles = { moving: "Moving", launch: "Launch", shipped: "Shipped" };
      return Response.json({ id, title: titles[id], status: "in_review", priority: "high", labels: epicLabels, assignee: epicAssignee, description: epicDescription, acceptanceCriteria: "- Complete the whole outcome", comments: [{ id: "comment-1", author: "Epic owner", body: "<script>window.__epicXss=true</script>\n\nDiscuss the Epic.", createdAt: new Date().toISOString() }], url: `https://tracker.example/workspaces/w/epics/${id}` });
    }

    return Response.json({ ...filterState, status: status.value });
  };
  try {
    await showEpics();
    const panel = () => document.querySelector("dialog.ticket-panel[open]"), title = (name) => epicSection(name).querySelector("a.next-ticket");
    const chip = (name) => panel().querySelector(`[aria-label^="Override ${name}"]`);
    const fits = () => { const r = panel().getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && [...panel().querySelectorAll(".btn, .chips, .chain-row")].every((el) => el.getBoundingClientRect().right <= r.right + 0.5); };
    assert(!panel(), "no panel is open to start with");
    title("Moving").click(); await settle();
    assert(epicPanel.value === "moving" && panel()?.querySelector(".ticket-title").textContent === "Moving", "an Epic's title opens it in the side panel");
    assert(new URLSearchParams(location.search).get("epic") === "moving", "the panel is in the address");
    assert(panel().textContent.includes("Shared Epic outcome.") && panel().textContent.includes("Complete the whole outcome"), "the Epic panel reads its description and acceptance criteria");
    assert(panel().textContent.includes("In review") && panel().textContent.includes("Epic owner") && panel().textContent.includes("Discuss the Epic."), "canonical metadata and workspace discussion are visible");
    const panelLabels = () => [...panel().querySelectorAll(".ticket-title + .ticket-meta .label, .ticket-title + .ticket-meta .more-labels")].map((tag) => tag.lastChild.textContent).join();
    assert(panelLabels() === "app,web,relay,+1", `the panel shows the Epic's labels and folds the rest: ${panelLabels()}`);
    assert(!window.__epicXss && !panel().querySelector("script") && panel().textContent.includes("<script>"), "Epic Markdown stays inert text");
    epicDescription = "An updated Epic outcome.";
    epicAssignee = "LongWorkspaceMemberName".repeat(12);
    epicLabels = [];
    const beforeRefresh = epicReads, queueAt = status.value.upNext?.at;
    const publish = epicDetailsRevision => applyState({ delta: true, status: { epicDetailsRevision } });
    heldEpic = new Promise(resolve => { releaseEpic = resolve; });
    publish(1); await settle();
    assert(epicReads === beforeRefresh + 1, "a published status refresh rereads metadata while the queue is unchanged");
    for (const tick of [2, 3, 4]) { publish(tick); await settle(); }
    assert(status.value.upNext?.at === queueAt, "queue-content timestamps stay stable through metadata refreshes");
    assert(epicReads === beforeRefresh + 1, "inventory bursts share an unfinished Epic read");
    heldEpic = null; releaseEpic(); await settle();
    assert(epicReads === beforeRefresh + 2, "one follow-up settles the accumulated refreshes");
    assert(panel().textContent.includes(epicDescription), "an inventory refresh updates metadata on an active Epic");
    assert(panelLabels() === "", "labels removed in the tracker leave the panel");
    const assignee = panel().querySelector('[data-tip^="Assignee:"]');
    assert(assignee.getBoundingClientRect().right <= panel().getBoundingClientRect().right && assignee.scrollWidth <= assignee.clientWidth, "long workspace member names wrap inside the panel");
    epicFailure = true;
    publish(5); await settle();
    assert(panel().querySelector('[role="alert"]')?.textContent.includes("Could not read"), "failed metadata refreshes remain visible");
    epicFailure = false;
    byText("button", "Retry", panel()).click(); await settle();
    assert(!panel().querySelector('[role="alert"]') && panel().textContent.includes(epicDescription), "Retry settles the error and keeps the Epic available");


    assert(!epicSection("Moving").querySelector(".chain-row") && epicToggle("Moving").getAttribute("aria-expanded") === "false", "the panel leaves the row closed; the chevron opens it in place");
    assert(panel().querySelectorAll(".chain-row").length === 4 && panel().textContent.includes("2 tickets"), "the panel lists the Epic's tickets and what keeps it open");
    // A running Epic's overrides are its plan's own, not the page's start choices.
    assert(chip("label limits").getAttribute("aria-pressed") === "true" && chip("quota reserve").getAttribute("aria-pressed") === "false" && !panel().querySelector('[aria-label="Start provider"]'), "a running Epic shows the limits it overrides and no start provider");
    assert(fits(), "the panel and its controls stay inside the viewport");
    const body = panel().querySelector(".dialog-body");
    assert(body.scrollWidth === body.clientWidth, "Epic member rows fit the scrolling detail body");
    chip("quota reserve").click(); await settle();
    assert(JSON.stringify(posts) === JSON.stringify([["/api/plans/moving-plan/overrides", { overrideLimits: ["labels", "reserve"] }]]), `changing a chip saves the plan's overrides: ${JSON.stringify(posts)}`);
    chip("label limits").click(); await settle();
    assert(JSON.stringify(posts[1][1]) === JSON.stringify({ overrideLimits: [] }), `the last override can be turned off: ${JSON.stringify(posts[1])}`);
    // So are its providers and model: providers add up, and a model needs exactly one of them.
    const runsOn = (name) => panel().querySelector(`[aria-label="Provider"] [aria-label="${name}"]`), model = () => panel().querySelector('[role="combobox"][aria-label^="Model"]');
    const saved = async (choice) => {
      const [url, body] = posts.pop();
      assert(url === "/api/plans/moving-plan/provider" && JSON.stringify(body) === JSON.stringify(choice), `the Epic's plan takes ${JSON.stringify(choice)}: ${url} ${JSON.stringify(body)}`);
      status.value = { ...status.value, plans: status.value.plans.map((p) => p.id === "moving-plan" ? { ...p, provider: undefined, ...choice } : p) }; await settle();
    };
    assert(runsOn("Codex").getAttribute("aria-pressed") === "true" && model()?.textContent.trim() === "Sol", "a running Epic shows the provider and model it runs on");
    runsOn("Antigravity").click(); await settle();
    await saved({ model: "auto", provider: "codex,antigravity" });
    assert(!model() && epicSection("Moving").querySelector(".epic-choice").textContent.startsWith("Codex and Antigravity"), "two providers offer no single model, and the row names both");
    assert(fits(), "the provider controls stay inside the viewport");
    runsOn("Antigravity").click(); await settle();
    await saved({ model: "auto", provider: "codex" });
    model().click(); await settle();
    byText('[role="option"]', "Sol", panel()).click(); await settle();
    await saved({ model: "preset-sol" });
    runsOn("Auto").click(); await settle();
    await saved({ model: "auto" });
    assert(runsOn("Auto").getAttribute("aria-pressed") === "true" && runsOn("Codex").getAttribute("aria-pressed") === "false", "Auto clears the picked providers");
    assert(byText("button", "Cancel Epic", panel()), "a running Epic can be cancelled from its panel");
    // A ticket opens over the Epic and closing it returns to the Epic.
    panel().querySelector(".chain-row").click(); await settle();
    assert(ticketPanel.value === "APP-7" && epicPanel.value === "moving", `a ticket in the panel opens over the Epic: ${ticketPanel.value}`);
    // Dismissed the way Done, Escape and the backdrop do it: the native dialog closes first.
    panel().close(); await settle();
    assert(!ticketPanel.value && panel()?.querySelector(".ticket-title")?.textContent === "Moving", "closing the ticket returns to the Epic, open again");
    closeEpic(); await settle();
    assert(!epicPanel.value && !panel() && !new URLSearchParams(location.search).has("epic"), "closing the panel clears it from the address");
    // Beside the page the panel has no backdrop: a row behind it opens its own Epic, a tap on the page closes it.
    title("Moving").click(); await settle();
    if (!panel().matches(":modal")) {
      title("Launch").click(); await settle();
      assert(epicPanel.value === "launch" && panel()?.querySelector(".ticket-title").textContent === "Launch", "a row behind the docked panel opens its own Epic");
      root.querySelector(".page-head h1").click(); await settle();
      assert(!epicPanel.value && !panel() && !new URLSearchParams(location.search).has("epic"), "a tap on the page behind the docked panel closes it");
    } else { closeEpic(); await settle(); }
    // An Epic that has not started: Run with the page's own start choices.
    title("Launch").click(); await settle();
    assert(panel().querySelector('[aria-label="Start provider"]') && chip("label limits").getAttribute("aria-pressed") === "true", "an Epic not yet started offers the page's start choices");
    assert(fits(), "the start controls stay inside the viewport");
    panel().querySelector('[aria-label="Start after: No wait"]').click(); await settle();
    byText('[role="option"]', "Moving", panel()).click(); await settle();
    panel().querySelector('button[aria-label="Queue Epic"]').click(); await settle();
    assert(JSON.stringify(dispatches) === JSON.stringify([{ epic: "launch", model: "auto", overrideLimits: ["labels"], afterPlanId: "moving-plan" }]), `Queue Epic sends the selected plan: ${JSON.stringify(dispatches)}`);
    const queued = { id: "launch-plan", state: "active", model: "auto", overrideLimits: ["labels"], tickets: epicRows()[0].tickets,
      epic: { id: "launch", title: "Launch", after: { planId: "moving-plan", title: "Moving" } } };
    status.value = { ...status.value, plans: [...status.value.plans, queued] }; await settle();
    assert(epicTag("Launch") === "Queued" && panel().textContent.includes("Waiting for Moving to finish."), "the queued Epic names its predecessor");
    assert(posts.length === 2, "starting an Epic changes no plan");
    closeEpic(); await settle();
    root.querySelector("details.epic-finished summary").click(); await settle();
    epicDescription = "Fresh details for a finished Epic.";
    title("Shipped").click(); await settle();
    assert(panel().textContent.includes(epicDescription) && panel().querySelector('[data-tip="Epic status"]')?.textContent === "In review" && panel().querySelector(".epic-state")?.textContent.includes("Done"), "finished plans read fresh metadata and keep canonical status apart from Factory state");
    closeEpic(); await settle();
    navigate("/queue?view=epics&epic=unknown"); await settle();
    assert(panel()?.querySelector(".ticket-title")?.textContent === "Epic" && panel().textContent.includes(epicDescription), "an unlisted Epic with no title still shows its details");
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { releaseEpic?.(); if (ticketPanel.value) closeTicket(); if (epicPanel.value) closeEpic(); window.fetch = oldFetch; window.history.replaceState(null, "", oldUrl); operations.value = []; setSessionProvider("auto"); setSessionOverrides(["idle", "reserve", "labels"]); }
}
// A running Epic's settings from its row's context menu; one that has not started has none to change.
async function editEpicFromMenu() {
  const oldFetch = window.fetch, posts = [];
  window.fetch = async (url, init) => {
    if (url.startsWith?.("/api/plans/")) { posts.push([url, JSON.parse(init.body)]); return Response.json({ ok: true }); }
    return Response.json({ ...filterState, status: status.value });
  };
  const menu = async (title) => {
    epicSection(title).querySelector("a.next-ticket").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 200 })); await settle();
    return root.querySelector(".context-menu:popover-open");
  };
  const dialog = () => root.querySelector("dialog[open]");
  const choose = async (field) => { (await menu("Moving")).querySelector(`[aria-label="Change ${field} for Epic Moving"]`).click(); await settle(); };
  const save = async () => { byText("button", "Save", dialog()).click(); await until(() => !dialog()); };
  try {
    await showEpics();
    await choose("overrides");
    assert(dialog().querySelector('[aria-label="Override label limits"]').getAttribute("aria-pressed") === "true" && !dialog().querySelector('[aria-label="Provider"]') && byText("button", "Save", dialog()).disabled, "the editor starts on the Epic's own overrides");
    dialog().querySelector('[aria-label="Override quota reserve"]').click(); await settle();
    await save();
    await choose("provider");
    dialog().querySelector('[aria-label="Provider"] [aria-label="Claude"]').click(); await settle();
    await save();
    assert(JSON.stringify(posts) === JSON.stringify([["/api/plans/moving-plan/overrides", { overrideLimits: ["labels", "reserve"] }], ["/api/plans/moving-plan/provider", { model: "auto", provider: "claudeAgent,codex" }]]), `the menu saves the running Epic's settings: ${JSON.stringify(posts)}`);
    assert(!(await menu("Launch")).querySelector('[aria-label^="Change "]'), "an Epic not yet started offers no running settings");
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { window.fetch = oldFetch; }
}
// Epics spread over two configured projects and none, for the By project groups.
async function showProjectEpics(extra) {
  const member = (n, projectId, extra) => epicTicket(n, { projectId, ...extra });
  const epic = (id, tickets, extra) => ({ id, title: id, restrictedCount: 0, planId: null, tickets, ...extra });
  await showEpics({ plans: [], epics: [
    epic("Mostly beta", [member(1, "q"), member(2, "q"), member(3, "p"), member(4, "p", { outside: true }), member(5, "p", { outside: true })]),
    epic("1. Start", [member(13, "p")]),
    epic("10. Tied", [member(6, "q"), member(7, "p")]),
    epic("1. Blocked alpha", [member(8, "p")], { startBlock: { reason: "epic-restricted-tickets", message: "Blocked", tickets: [], restrictedCount: 0 } }),
    epic("2. Ready alpha", [member(9, "p")]),
    epic("Unreadable", []),
    epic("Elsewhere", [member(10, "other"), member(11, "other"), member(12, "q", { outside: true })]),
  ], ...extra });
}
const epicProject = (title) => [...epicSection(title).querySelectorAll(".next-wrap .epic-projects > span")].find((e) => e.checkVisibility())?.textContent;
const groupTitle = (g) => g.querySelector("summary").firstChild.textContent;
const epicGroupList = () => [...root.querySelectorAll(".epic-group")].map((g) => `${groupTitle(g)}:${[...g.querySelectorAll(".epic")].map(epicTitleOf).join("+")}`).join();
// By project, the Epics default, lists each Epic once, under the configured project with most of its own tickets, in config order.
async function epicProjects() {
  const oldUrl = location.href;
  try {
    await showProjectEpics();
    assert(epicGroupList() === "Alpha:1. Start+2. Ready alpha+10. Tied+1. Blocked alpha,Beta:Mostly beta,No project:Unreadable+Elsewhere", `Epics group by their main project by default: ${epicGroupList()}`);
    // Every project of an Epic's own tickets, the main one first and larger. Other Epics' tickets do not count.
    const icons = (title) => [...epicSection(title).querySelectorAll(".next-wrap .project-icon")];
    const named = (title) => icons(title).map((i) => i.alt).join();
    assert(named("Mostly beta") === "Beta,Alpha" && named("10. Tied") === "Alpha,Beta" && named("Elsewhere") === "", `an Epic shows its own projects, the main one first: ${named("Mostly beta")} / ${named("10. Tied")} / ${named("Elsewhere")}`);
    const [main, other] = icons("Mostly beta").map((i) => i.offsetWidth);
    assert(main > other && other > 0, `the main project is larger: ${main} / ${other}`);
    assert(["Mostly beta", "Elsewhere"].every((title) => !epicSection(title).querySelector(".next-wrap .meta > .tag").offsetWidth), "a grouped Epic's ring shows its state, so the row does not repeat it");
    await setEpicOpen("Mostly beta", true); await setEpicOpen("1. Start", true);
    const members = (title) => [...epicSection(title).querySelectorAll(".chain-row")].map((r) => r.querySelector(".meta-project")?.textContent ?? "").join();
    assert(members("Mostly beta") === "Beta,Beta,Alpha,Alpha,Alpha" && members("1. Start") === "", `tickets name their project only where an Epic spans several: ${members("Mostly beta")} / ${members("1. Start")}`);
    await setEpicOpen("Mostly beta", false); await setEpicOpen("1. Start", false);
    assert(!root.querySelector(".epic .next-wrap .epic-projects > span"), "a group named after the project does not repeat it on each row");
    const projects = config.value.projects;
    config.value = { ...config.value, projects: projects.toReversed() }; await settle();
    assert(epicGroupList().split(",").map((g) => g.split(":")[0]).join() === "Beta,Alpha,No project", `groups follow config order, which Settings sets: ${epicGroupList()}`);
    config.value = { ...config.value, projects }; await settle();
    await openFilters();
    byText('[role="radio"]', "Queue order", dialog()).click(); await settle();
    await closeFilters();
    assert(epicGroupList() === "Ready:Mostly beta+1. Start+10. Tied+2. Ready alpha+Unreadable+Elsewhere,Can't start:1. Blocked alpha", `Queue order groups Epics by state: ${epicGroupList()}`);
    assert(["Mostly beta", "10. Tied", "Elsewhere"].map(epicProject).join() === "Beta,Alpha,", `outside its project's group a row names its project: ${["Mostly beta", "10. Tied", "Elsewhere"].map(epicProject)}`);
    // Two running Epics, one of them pinned below two other pins by number and by queue order.
    const run = (id, n) => ({ id: `${id}-plan`, state: "active", createdAt: "2026-01-02T00:00:00Z", model: "auto", overrideLimits: [], epic: { id, title: id }, tickets: [epicTicket(n)] });
    await showProjectEpics({ plans: [run("3. Live", 20), run("9. Pinned live", 21)], pinnedEpics: ["1. Start", "2. Ready alpha", "9. Pinned live"] });
    assert(epicGroupList().startsWith("Alpha:9. Pinned live+1. Start+2. Ready alpha+3. Live+10. Tied+1. Blocked alpha,"), `running Epics lead the pinned ones, then the rest of their project: ${epicGroupList()}`);
    const says = () => [...root.querySelectorAll(".epic-group .epic .next-wrap .meta > .tag")].filter((e) => e.checkVisibility()).map((e) => `${epicTitleOf(e.closest(".epic"))}:${e.textContent}`).join();
    assert(says() === "9. Pinned live:Running,3. Live:Running", `only running Epics say their state under a project: ${says()}`);
    assert(document.documentElement.scrollWidth <= innerWidth, "the state keeps the rows inside the page");
    await openFilters();
    byText('[role="radio"]', "Queue order", dialog()).click(); await settle();
    await closeFilters();
    assert(says() === "9. Pinned live:Running", `under Running the heading says it, under Pinned the row does: ${says()}`);
    stateTab("Up next").click(); await settle();
    await openFilters();
    assert(!byText('[role="radio"]', "By project", dialog()), "Up next does not offer By project");
    await closeFilters();
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { window.history.replaceState(null, "", oldUrl); }
}
// A waiting, a running and a finished Epic with labels of their own, one of them long, and one without.
async function showEpicLabels(filters) {
  const [launch, paused] = epicRows();
  const run = (id, title, state, labels, n) => ({ id: `${id}-plan`, state, createdAt: "2026-01-02T00:00:00Z", model: "auto", overrideLimits: [], ...(state === "done" && { finishedAt: new Date().toISOString() }), epic: { id, title, labels }, tickets: [epicTicket(n, { done: state === "done" })] });
  await showEpics({ epics: [{ ...launch, labels: ["app", "web"] }, paused],
    plans: [run("moving", "Moving", "active", ["relay", "component-with-a-long-name", "ci", "docs"], 7), run("over", "Shipped", "done", ["app"], 11)] }, filters);
}
const epicLabelsOf = (title) => [...epicSection(title).querySelectorAll(".next-wrap .label, .next-wrap .more-labels")].map((tag) => tag.lastChild.textContent).join();
// An Epic's own labels are on its row in every state, are choices of the tag filter, and count for each of its tickets.
async function epicLabels() {
  const oldUrl = location.href;
  try {
    await showEpicLabels();
    root.querySelector("details.epic-finished summary").click(); await settle();
    const all = ["Launch", "Moving", "Shipped", "Paused"].map(epicLabelsOf).join(" / ");
    assert(all === "app,web / relay,component-with-a-long-name,ci,+1 / app / ", `each row shows its Epic's labels: ${all}`);
    assert(epicProject("Shipped") === "Alpha" && !epicProject("Launch"), "a finished Epic names its project; one under its project does not");
    assert(document.documentElement.scrollWidth <= innerWidth, "labels keep the rows inside the page");
    await openFilters();
    const choices = await choicesOf("Tags");
    assert(["app", "bug", "docs", "relay", "web"].every((tag) => choices.includes(tag)), `the tag filter lists the Epics' labels beside their tickets': ${choices}`);
    await pickFilter("Tags", "app"); await closeFilters();
    assert(epicTitles() === "Launch,Shipped", `a tag leaves the Epics that carry it: ${epicTitles()}`);
    assert(epicCount("Launch").endsWith("4 matching"), `every ticket of a matching Epic counts: ${epicCount("Launch")}`);
    await showEpicLabels("&tags=app&tags=bug&tagMode=and");
    assert(epicTitles() === "Launch" && epicCount("Launch").endsWith("1 matching"), `All takes one tag from the Epic and one from its ticket: ${epicTitles()} ${epicCount("Launch")}`);
    await showEpicLabels("&tagsNot=app");
    assert(epicTitles() === "Moving,Paused", `Without tags hides an Epic that carries one: ${epicTitles()}`);
    stateTab("Up next").click(); await settle();
    await openFilters();
    assert(!(await choicesOf("Tags")).includes("relay"), "Up next, whose tickets match on their own labels, does not offer an Epic's");
    await closeFilters();
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { window.history.replaceState(null, "", oldUrl); }
}
// An Epic group closes from anywhere on its title bar; the browser remembers the closed ones, also when the group moves.
async function epicGroups() {
  const oldUrl = location.href, projects = config.value?.projects;
  try {
    await showProjectEpics();
    assert([...root.querySelectorAll(".epic-group")].every((g) => g.matches("details") && g.querySelector("summary")), "every Epic group is a disclosure that collapses");
    const group = (name) => [...root.querySelectorAll(".epic-group")].find((g) => groupTitle(g) === name);
    const stored = () => JSON.parse(localStorage.getItem("factoryEpicGroups") ?? "[]");
    assert(root.querySelectorAll(".epic-group[open]").length === 3, "every group starts open");
    const bar = group("Beta").querySelector("summary"), box = bar.getBoundingClientRect();
    assert(box.right >= group("Beta").getBoundingClientRect().right - 1, "the title bar spans the group");
    assert(!matchMedia("(pointer: coarse)").matches || box.height >= 44, `the title bar is a full touch target: ${box.height}`);
    bar.click(); await settle();
    assert(!group("Beta").open && JSON.stringify(stored()) === '["q"]', `a closed group is remembered: ${JSON.stringify(stored())}`);
    config.value = { ...config.value, projects: config.value.projects.toReversed() }; await settle();
    assert(groupTitle(root.querySelector(".epic-group")) === "Beta" && !group("Beta").open && group("Alpha").open, "a group keeps its open state when it moves");
    group("Beta").querySelector("summary").click(); await settle();
    assert(group("Beta").open && JSON.stringify(stored()) === "[]", "an opened group is forgotten");
    // A link that names an Epic, as Now's rows do, opens the group that holds it.
    group("Beta").querySelector("summary").click(); await settle();
    navigate(`/queue?view=epics&open=${encodeURIComponent("Mostly beta")}`); await settle();
    assert(group("Beta").open && JSON.stringify(stored()) === "[]" && group("Beta").querySelector(".epic .chain-row"), "following an Epic's link opens its closed group and its tickets");
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { if (projects) config.value = { ...config.value, projects }; window.history.replaceState(null, "", oldUrl); }
}
async function epics() {
  setSessionProvider("auto"); setSessionOverrides(["labels"]);
  const oldFetch = window.fetch, oldUrl = location.href, dispatches = [], cancels = [];
  let hold = Promise.resolve();
  window.fetch = async (url, init) => {
    if (url === "/api/history") return Response.json([]);
    if (url === "/api/dispatch") {
      const input = JSON.parse(init.body), id = init.headers["Idempotency-Key"];
      dispatches.push(input);
      await hold;
      return Response.json({ id, input, state: "done", result: { data: { reason: "epic-project-not-included", message: "Epic Launch changed: OTHER-9 is in a project Forge does not run." } } });
    }
    if (url.startsWith?.("/api/plans/")) { cancels.push(url); return Response.json({ ok: true }); }
    if (url.startsWith?.("/api/tickets/")) return Response.json({ message: "Ticket not found" }, { status: 404 });
    return Response.json({ ...filterState, status: status.value });
  };
  const settled = async () => { await until(() => !operations.value.some(op => ["queued", "running"].includes(op.state))); await settle(); };
  try {
    await showEpics();
    // The tab, its count, and the controls that stay put.
    assert(stateTab("Epics"), "Runs has an Epics tab");
    assert(stateTab("Epics").textContent === "Epics4", `the tab counts open Epics: ${stateTab("Epics").textContent}`);
    assert(stateTab("Epics").getAttribute("aria-checked") === "true", "the state link opens the tab");
    await openFilters();
    assert(!dialog().querySelector('[aria-label="Provider"]'), "Epics do not filter by provider");
    await closeFilters();
    // One row per Epic, latest run first; finished Epics wait in a collapsed group.
    const finishedGroup = () => root.querySelector("details.epic-finished");
    assert(epicTitles() === "Moving,Launch,Paused,Hidden,Shipped,Stopped", `older runs of an Epic are not listed: ${epicTitles()}`);
    assert(finishedGroup() && !finishedGroup().open, "finished Epics start in a collapsed group");
    assert(finishedGroup().querySelector("summary").textContent === "Finished2", `the group counts finished Epics: ${finishedGroup().querySelector("summary").textContent}`);
    assert([...finishedGroup().querySelectorAll(".epic")].map(epicTitleOf).join() === "Shipped,Stopped", "only finished Epics are in the group");
    assert(!matchMedia("(pointer: coarse)").matches || finishedGroup().querySelector("summary").offsetHeight >= 44, "the Finished header is a full touch target");
    assert(epicSection("Shipped").querySelector(".tag").textContent === "Done", "a cancelled run that was run again shows its later result");
    // Collapsed by default: the summary and anything that needs attention stay, the tickets wait to be opened.
    assert(!root.querySelector(".epic .chain-row"), "every Epic starts collapsed");
    const launch = epicSection("Launch");
    assert(epicTitles() === "Moving,Launch,Paused,Hidden,Shipped,Stopped", `Epics list open then finished: ${epicTitles()}`);
    assert(epicCount("Launch") === "0 of 4 done", "each Epic counts its tickets");
    assert(epicTag("Launch") === "Ready" && epicTag("Paused") === "Can't start" && epicTag("Moving") === "Running" && epicTag("Shipped") === "Done" && epicTag("Stopped") === "Cancelled", "each Epic has one state tag");
    const rowHeight = launch.querySelector(".next").offsetHeight, controls = matchMedia("(pointer: coarse)").matches ? 44 : 32;
    assert(innerWidth < 500 || rowHeight <= controls + 22, `a collapsed Epic is one list row, not a section: ${rowHeight}px`);
    assert(epicToggle("Launch").getAttribute("aria-expanded") === "false", "the title reports its collapsed state");
    assert(runEpic("Launch") && !root.querySelector('.epic [role="combobox"]'), "a collapsed Epic can still start, with no model picker of its own");
    assert(!root.querySelector(".epic-note"), "a collapsed Epic has no explanatory text");
    assert(epicIssue("Paused") === notIncluded && epicIssue("Hidden") === cannotRead, "a blocked Epic's symbol carries its reason");
    assert(!epicIssue("Launch") && !epicIssue("Moving") && !epicIssue("Shipped") && !epicIssue("Stopped"), "only an Epic that cannot start has the symbol");
    assert(runEpic("Paused").disabled && runEpic("Paused").dataset.tip === notIncluded, "a blocked Run is unclickable and says why on hover");
    assert(epicSection("Moving").querySelector('button[aria-label="Cancel Epic"]'), "a collapsed running Epic can still be cancelled");
    for (const title of ["Launch", "Paused", "Hidden", "Moving", "Stopped"]) await setEpicOpen(title, true);
    assert(!epicSection("Shipped").querySelector(".chain-row"), "opening one Epic leaves the others collapsed");
    // Rows through the shared renderer.
    assert(launch.querySelectorAll(".chain-row").length === 4, "one row per ticket");
    assert(launch.textContent.includes("after APP-1"), "a blocked member names what it waits for");
    assert(launch.querySelector('.chain-row [role="img"][aria-label="Automation ready"]'), "a member ready for automation carries the readiness symbol");
    assert(launch.textContent.includes("outside this Epic"), "a blocker outside the Epic is marked");
    assert(epicSection("Moving").textContent.includes("Automation is off for this ticket"), "a member without readiness says why");
    assert(epicSection("Paused").textContent.includes("waiting on legal"), "a member on hold says why");
    assert(!launch.textContent.includes("waiting for a slot") && !launch.querySelector(".chain-fix"), "an Epic that has not started promises nothing and offers no start for its tickets");
    assert(openRun({ id: "e2", key: "APP-2" }) === false, "a target-less plan does not read as a ticket's open run");
    // Start: exact payload, duplicate protection, refusal feedback.
    // A ticket row opens the ticket in the panel; the panel's history entry is undone before the next step.
    const firstRow = launch.querySelector(".chain-row");
    firstRow.click(); await settle();
    assert(ticketPanel.value === "APP-1" && new URLSearchParams(location.search).get("ticket") === "APP-1", `a ticket row opens its ticket: ${ticketPanel.value}`);
    closeTicket(); await until(() => !ticketPanel.value); await settle();
    assert(!ticketPanel.value && epicSection("Launch").querySelectorAll(".chain-row").length === 4, "closing the ticket returns to the open Epic");
    assert(runEpic("Launch").getAttribute("aria-label") === "Run Epic Launch" && !runEpic("Launch").textContent.trim() && runEpic("Launch").querySelector(".icon-play"), "Run is an icon-only button named for the Epic");
    let release; hold = new Promise(resolve => { release = resolve; });
    const run = runEpic("Launch");
    run.click(); await settle();
    assert(JSON.stringify(dispatches[0]) === JSON.stringify({ epic: "launch", model: "auto", overrideLimits: ["labels"] }), `Run submits the page's choices with the automatic model: ${JSON.stringify(dispatches[0])}`);
    assert(root.querySelector(".operation")?.textContent.includes("Epic Launch"), "the request row names the Epic");
    assert(runEpic("Launch").disabled, "a pending start disables Run");
    run.click(); await settle();
    assert(startRun({ epic: "launch", model: "auto" }) === null, "a pending start refuses a second submission");
    release(); hold = Promise.resolve(); await settled();
    assert(dispatches.length === 1, "one request reached the server");
    assert(root.querySelector(".operation")?.textContent.includes("OTHER-9"), "a refusal is ordinary request feedback");
    assert(epicSection("Launch") && !runEpic("Launch").disabled && epicTitles().startsWith("Moving,Launch"), "a refusal does not change the Epic");
    operations.value = [{ id: "unknown", input: { epic: "launch" }, state: "uncertain" }]; await settle();
    assert(runEpic("Launch").disabled, "an uncertain start disables Run");
    assert(startRun({ epic: "launch", model: "auto" }) === null, "an uncertain start cannot be resubmitted");
    assert(startRun({ epic: "paused", model: "auto" }) !== null, "another Epic stays available"); await settled();
    operations.value = []; dispatches.length = 0;
    // A provider means automatic model selection.
    setSessionProvider("codex"); await settle();
    runEpic("Launch").click(); await settle(); await settled();
    assert(JSON.stringify(dispatches[0]) === JSON.stringify({ epic: "launch", model: "auto", provider: "codex", overrideLimits: ["labels"] }), `a provider is sent with the selected overrides: ${JSON.stringify(dispatches[0])}`);
    operations.value = [];
    setSessionProvider("auto"); await settle();
    // A start block is the scheduler's answer, and it lifts on a status update.
    const paused = () => epicSection("Paused");
    assert(runEpic("Paused").disabled && runEpic("Paused").getAttribute("aria-label").includes(notIncluded) && runEpic("Paused").dataset.tip.includes(notIncluded), "a blocked Run states the reason");
    assert(paused().querySelector(".epic-note")?.textContent === notIncluded, "the line names the missing project");
    assert(paused().querySelectorAll(".chain-row")[0].textContent.includes("project not included") && paused().querySelector(".chain-row .meta-detail").dataset.tip.includes("Its project is not included in Forge"), "the affected row says so in a few words, with the scheduler's sentence as its tooltip");
    assert(!paused().querySelectorAll(".chain-row")[1].textContent.includes("not included"), "other rows do not");
    assert(epicSection("Hidden").querySelector(".epic-note")?.textContent === cannotRead && runEpic("Hidden").disabled, "unreadable tickets block too, with their number");
    setSessionOverrides(["idle", "reserve", "labels", "providers"]); await settle();
    assert(runEpic("Paused").disabled, "overrides do not enable a blocked Run");
    setSessionProvider("codex"); await settle();
    assert(runEpic("Paused").disabled, "a forced provider does not enable a blocked Run");
    setSessionProvider("auto"); setSessionOverrides(["labels"]);
    status.value = { ...status.value, epics: status.value.epics.map(row => row.id === "paused" ? { ...row, startBlock: null, tickets: [epicTicket(6)] } : row) }; await settle();
    assert(!runEpic("Paused").disabled && runEpic("Paused").getAttribute("aria-label") === "Run Epic Paused" && !paused().querySelector(".epic-note") && !epicIssue("Paused"), "a cleared block enables Run and drops the symbol without a reload");
    // Running and finished.
    const moving = epicSection("Moving");
    assert(!runEpic("Moving"), "a running Epic has no Run");
    assert(epicCount("Moving") === "1 of 4 done", "a running Epic counts its plan's tickets");
    status.value = { ...status.value, jobs: [{ id: "j1", taskId: "e8", state: "waiting" }, { id: "j2", taskId: "e9", state: "running" }] }; await settle();
    assert(epicTag("Moving") === "Needs you" && epicCount("Moving") === "1 of 4 done · 1 running · 1 waiting for you", `a running Epic says what its runs are doing: ${epicCount("Moving")}`);
    status.value = { ...status.value, jobs: [] }; await settle();
    assert(moving.querySelector(".epic-choice")?.textContent === "Sol · Override label limits", `the recorded choices show: ${moving.querySelector(".epic-choice")?.textContent}`);
    assert(moving.querySelector(".epic-note")?.textContent.includes("2 tickets"), "hidden tickets keep a running Epic open");
    assert(moving.textContent.includes("no free Codex slot") && [...moving.querySelectorAll(".meta-detail[data-tip]")].some(e => e.dataset.tip.includes("Waiting for a free Codex slot")), "scheduler notes reach the row in a few words, whole in the tooltip");
    // A ticket its running Epic keeps waiting can be started by name with every limit overridden.
    assert(moving.querySelector('.chain-fix button[aria-label^="Start APP-"]'), "a waiting ticket of a running Epic offers Start now");
    moving.querySelector('button[aria-label="Cancel Epic"]').click(); await settle();
    assert(document.querySelector("dialog[open]")?.textContent.includes("Tickets already running finish on their own."), "cancelling asks through the shared confirmation");
    byText("button", "Cancel Epic", document.querySelector("dialog[open]")).click(); await settle();
    assert(cancels.join() === "/api/plans/moving-plan/cancel", `cancelling posts the plan: ${cancels.join()}`);
    assert(epicSection("Stopped").querySelectorAll(".chain-row")[1].textContent.includes("Not run"), "a cancelled plan does not promise its remaining tickets");
    assert(!epicCount("Hidden"), "an Epic with no readable tickets has nothing to count");
    assert([...root.querySelectorAll(".chain-row small")].every(s => s.scrollWidth <= s.clientWidth), "a row's reason is never clipped");
    // An open Epic stays open across live updates and leaving the tab, including when its start turns its row into a plan.
    status.value = { ...status.value }; await settle();
    assert(epicSection("Launch").querySelectorAll(".chain-row").length === 4, "a status update keeps an Epic open");
    stateTab("Up next").click(); await settle();
    stateTab("Epics").click(); await settle();
    assert(epicSection("Launch").querySelectorAll(".chain-row").length === 4, "leaving the tab keeps an Epic open");
    const launchRow = status.value.epics.find(row => row.id === "launch");
    status.value = { ...status.value, epics: status.value.epics.filter(row => row !== launchRow), plans: [...status.value.plans, { ...launchRow, id: "launch-plan", state: "active", model: "auto", overrideLimits: true, epic: { id: "launch", title: "Launch", restrictedCount: 0 } }] }; await settle();
    assert(epicSection("Launch").querySelectorAll(".chain-row").length === 4, "starting an Epic keeps it open");
    status.value = { ...status.value, epics: [launchRow, ...status.value.epics], plans: status.value.plans.filter(plan => plan.id !== "launch-plan") }; await settle();
    for (const title of ["Launch", "Paused", "Hidden", "Moving", "Stopped"]) await setEpicOpen(title, false);
    assert(!root.querySelector(".epic .chain-row"), "the title closes an open Epic");
    // Search and filters. A title match keeps the choice to open; a narrowed Epic has to show why it matched.
    await epicSearch("launch");
    assert(epicTitles() === "Launch" && !epicKeys("Launch"), `an Epic title match stays collapsed: ${epicTitles()}`);
    await setEpicOpen("Launch", true);
    assert(epicKeys("Launch") === "APP-1,APP-2,APP-3,APP-4", "an Epic title matches the whole Epic");
    await setEpicOpen("Launch", false);
    await epicSearch("ship");
    assert(finishedGroup().open && epicTitles() === "Shipped", "a search opens the finished group to show its matches");
    await epicSearch("APP-2");
    assert(epicTitles() === "Launch" && !epicKeys("Launch") && epicToggle("Launch").getAttribute("aria-expanded") === "false" && !epicToggle("Launch").disabled, `a narrowed Epic stays collapsed and can open: ${epicTitles()}`);
    assert(epicCount("Launch").includes("1 matching"), `a narrowed Epic counts its matches: ${epicCount("Launch")}`);
    await setEpicOpen("Launch", true);
    assert(epicKeys("Launch") === "APP-2", `an opened narrowed Epic shows only the matching rows: ${epicKeys("Launch")}`);
    assert(root.querySelector(".page-head h1 small").textContent === "1", "the title counts the Epics a search leaves");
    await epicSearch("nothing here");
    assert(!epicTitles() && root.textContent.includes("No Epics match.") && !root.textContent.includes("No open Epics."), "a search with no match says so");
    await epicSearch("");
    await openFilters();
    await pickFilter("Tags", "bug");
    assert(epicTitles() === "Launch" && epicKeys("Launch") === "APP-1", `Filter narrows an open Epic's rows and hides Epics with none: ${epicTitles()}`);
    await clearFilters();
    await setEpicOpen("Launch", false);
    await pickFilter("Priority", "High");
    assert(epicTitles() === "Launch" && !epicKeys("Launch") && epicCount("Launch").includes("1 matching") && !epicSection("Hidden"), "a filter leaves a closed Epic closed and hides an Epic with no rows");
    await clearFilters();
    await closeFilters();
    assert(epicTitles() === "Moving,Launch,Paused,Hidden,Shipped,Stopped", "clearing restores every Epic");
    assert(!finishedGroup().open, "clearing closes the finished group again");
    assert(!root.querySelector(".epic .chain-row") && !epicCount("Launch")?.includes("matching"), "clearing a search or filter leaves Epics closed and drops the match count");
    // Up next lists the running Epic with the chain, under Queued.
    stateTab("Up next").click(); await settle();
    assert(root.querySelector(".queued .epic")?.textContent.includes("Moving"), "a running Epic is listed under Queued on Up next");
    const chainMenu = root.querySelector('.queued button[aria-label="More actions for the chain to APP-15"]');
    assert(root.querySelector(".queued").textContent.includes("Chain to APP-15") && root.textContent.includes("Last") && chainMenu && !root.querySelector('.queued .next-secondary'), "a chain keeps its title, target row and three-dot menu");
    chainMenu.click(); await settle();
    assert(root.querySelector('.next-menu:popover-open button[aria-label="Cancel chain"]') && root.querySelector('.next-menu:popover-open button[aria-label="Change provider for chain to APP-15"]') && root.querySelector('.next-menu:popover-open button[aria-label="Move chain to APP-15 to the top"]'), "the chain's three-dot menu holds Move to the top, Change provider and Cancel");
    chainMenu.click(); await settle();
    stateTab("Epics").click(); await settle();
    // Nothing to show.
    status.value = { ...status.value, epics: [], plans: [] }; await settle();
    assert(root.querySelector(".empty")?.textContent === "No open Epics." && stateTab("Epics").textContent === "Epics0", "no Epics reads as empty");
    status.value = { ...status.value, plans: epicPlans().filter(p => p.id === "over-plan") }; await settle();
    assert(root.querySelector(".empty")?.textContent === "No open Epics." && epicTitles() === "Shipped", "finished plans stay listed below the empty line");
    // A long catalog with long names and three-digit counts.
    const long = "A realistic Epic title with enough detail to wrap on a folded phone display";
    status.value = { ...status.value, plans: [], epics: Array.from({ length: 149 }, (_, i) => ({ id: `e-${i}`, title: `${long} ${i}`, restrictedCount: 0, planId: null, startBlock: null, tickets: Array.from({ length: i ? 2 : 149 }, (_, n) => epicTicket(1000 + n, { title: long, done: n < 12 })) })) }; await settle();
    assert(stateTab("Epics").textContent === "Epics149", "three-digit tab count");
    assert(root.querySelector(".epic-progress").textContent === "12 of 149 done", "three-digit Epic count");
    const inside = el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; };
    const coarse = matchMedia("(pointer: coarse)").matches, first = root.querySelector(".epic");
    assert(inside(first.querySelector(".next-actions")) && inside(first.querySelector(".next-toggle")), "title and start controls stay inside the viewport");
    assert(!coarse || (first.querySelector(".epic-run").offsetHeight >= 44 && first.querySelector(".epic-run").offsetWidth >= 44), "Run is a full touch target");
    assert(!coarse || first.querySelector(".next-toggle").offsetHeight >= 44, "the title is a full touch target");
    first.querySelector(".next-toggle").click(); await settle();
    assert(first.querySelectorAll(".chain-row").length === 149, "a long Epic opens");
    assert(document.documentElement.scrollWidth <= innerWidth, "the Epics tab has no horizontal overflow");
    first.querySelector(".next-toggle").click(); await settle();
    return { passed: true, viewport: [innerWidth, innerHeight], coarse };
  } finally { window.fetch = oldFetch; window.history.replaceState(null, "", oldUrl); operations.value = []; setSessionProvider("auto"); setSessionOverrides(["idle", "reserve", "labels"]); }
}
async function showQueued() {
  await showProjects();
  const queued = (id, n) => ({ id, queued: true, state: 'active', model: 'preset-sol', overrideLimits: [], tickets: [], target: { ...filterState.status.upNext.tickets[n], blockedBy: [], runnable: true, note: 'Waiting for a free app slot' } });
  status.value = { ...filterState.status, plans: [queued('queued-run', 0), queued('queued-run-2', 1)] };
  await settle();
}

// The Queued section's hold switch: its state, the request it sends, and an empty held queue staying on the page.
async function hold() {
  await showQueued();
  const withQueue = (enabled, plans = status.value.plans) => ({ ...filterState, config: { ...filterState.config, queue: { enabled } }, status: { ...filterState.status, plans } });
  const section = () => root.querySelector('section.queued'), toggle = () => root.querySelector('.page-actions [role="switch"][aria-label="Queued runs"]');
  const state = () => toggle().closest('.automation').querySelector('b').textContent;
  assert(toggle()?.checked && state() === 'Queue on', 'a queue that starts runs shows its switch on');
  applyState(withQueue(false)); await settle();
  assert(!toggle().checked && state() === 'Queue held', 'a held queue says so');
  const oldFetch = window.fetch, posts = [];
  let enabled = false;
  window.fetch = async (url, init) => {
    if (url === '/api/queue/enabled') { posts.push(JSON.parse(init.body)); enabled = posts.at(-1).enabled; return Response.json({ ok: true }); }
    return Response.json(withQueue(enabled));
  };
  try {
    toggle().click();
    await until(() => toggle()?.checked); await settle();
    assert(JSON.stringify(posts) === JSON.stringify([{ enabled: true }]) && toggle().checked, `the switch releases the queue: ${JSON.stringify(posts)}`);
  } finally { window.fetch = oldFetch; }
  applyState(withQueue(false, [])); await settle();
  assert(toggle() && !toggle().checked && !section(), 'an empty held queue keeps its switch without a section');
  applyState(withQueue(true, [])); await settle();
  assert(toggle()?.checked && !section(), 'an empty queue that starts runs keeps its switch without a section');
  for (const view of ["Epics", "Sessions", "Reports", "Inbox", "Up next"]) {
    stateTab(view).click(); await settle();
    assert(toggle(), `the ${view} view has the queue switch`);
    assert(document.documentElement.scrollWidth <= innerWidth, `the ${view} head fits the viewport`);
  }
  return { passed: true, viewport: [innerWidth, innerHeight] };
}

// A clock tick on the Queue page renders only the times, and the queue's read time still moves.
async function clockTick() {
  await showQueued();
  await checkTickRendersTimesOnly("Queue");
  const read = () => [...root.querySelectorAll("p.hint")].find((p) => p.textContent.startsWith("Queue read")).textContent, before = read();
  await tickRenders(60 * 60_000);
  assert(read() !== before, `the queue's read time follows the clock: ${before} -> ${read()}`);
  clock.value = Date.now();
  return { passed: true, viewport: [innerWidth, innerHeight] };
}

// Up next with a running Epic, a chain and a queued run in one Queued list, and the order the page sends on a move.
async function showOrder() {
  await showEpics();
  const run = { id: 'queued-run', queued: true, state: 'active', model: 'auto', overrideLimits: [], tickets: [], target: epicTicket(30, { note: 'Waiting for a free Codex slot' }) };
  status.value = { ...status.value, plans: [...status.value.plans, run] };
  navigate('/queue', true); await settle();
}
async function reorder() {
  await showOrder();
  const active = () => status.value.plans.filter(p => p.state === 'active').map(p => p.id), before = active();
  const rows = () => [...root.querySelectorAll('.queued .sortable-row')];
  assert(root.querySelectorAll('.queued').length === 1 && root.querySelector('.queued > summary small').textContent === String(before.length), 'queued runs, chains and running Epics share one counted section');
  assert(rows().length === before.length && rows().every(row => row.querySelector('.grip')), 'each one is a row with a handle');
  assert(before.join() === 'moving-plan,chain,queued-run' && rows()[0].querySelector('.epic'), 'the running Epic is listed with the chain and the queued run');
  assert(rows()[1].textContent.includes('Chain to APP-15') && rows()[1].querySelectorAll('.chain-row').length === 3, 'a chain keeps its tickets under its own row');
  assert(!root.querySelector('.queued .next-secondary') && rows().every(row => row.querySelector('.next-more button')), 'every row in Your queue uses a three-dot menu');
  const epicMenu = rows()[0].querySelector('button[aria-label="More actions for Epic Moving"]');
  assert(epicMenu, 'a running Epic in Your queue has a named three-dot menu');
  epicMenu.click(); await settle();
  assert(root.querySelector('.next-menu:popover-open button[aria-label="Change provider for Epic Moving"]') && root.querySelector('.next-menu:popover-open button[aria-label="Cancel Epic"]'), 'the running Epic menu offers Change provider and Cancel Epic');
  epicMenu.click(); await settle();
  const oldFetch = window.fetch, sent = [];
  window.fetch = async (url, init) => {
    if (url === '/api/plans/order') { sent.push(JSON.parse(init.body).ids); return Response.json({ ok: true }); }
    return Response.json({ ...filterState, status: status.value });
  };
  try {
    rows().at(-1).querySelector('.grip').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    await until(() => sent.length);
    await settle();
    const want = 'moving-plan,queued-run,chain';
    assert(sent.length === 1 && sent[0].join() === want, 'a move sends every active plan in its new order');
    assert(active().join() === want && rows()[1].textContent.includes('APP-30'), 'the list shows the new order');
    rows()[1].querySelector('.next-more button').click(); await settle();
    root.querySelector('.next-menu:popover-open button[aria-label="Move APP-30 to the top"]').click();
    await until(() => sent.length === 2);
    await settle();
    assert(sent[1].join() === 'queued-run,moving-plan,chain' && rows()[0].textContent.includes('APP-30'), 'Move to the top from the three-dot menu moves the row to the top');
  } finally { window.fetch = oldFetch; }
  return { passed: true };
}

// Earlier work holds APP-4 back: its held row and its ticket panel offer one icon-only Investigate in T3 button, and
// starting it asks first, then posts the reconcile request. APP-5 is held for another reason and offers none.
async function investigate() {
  const oldFetch = window.fetch, posts = [], held = [
    { key: "APP-4", projectId: "p", title: "Leftover branch", reason: "Existing Git branch references this ticket", conflict: "artifacts", evidence: { threads: [], refs: ["refs/heads/feat/APP-4-old"], openPR: false } },
    { key: "APP-5", projectId: "p", title: "Unclassified", reason: "Ticket needs a native difficulty before dispatch" },
  ];
  let release;
  const sending = new Promise(resolve => { release = resolve; });
  window.fetch = async (url, init) => {
    if (init?.method === "POST") { posts.push([url, JSON.parse(init.body)]); await sending; return Response.json({ id: init.headers["Idempotency-Key"], state: "done", result: { data: { reason: "reconcile-running", message: "APP-4 already has an open run." } } }); }
    if (url === "/api/history") return Response.json([]);
    if (url === "/api/tickets/APP-4") return Response.json({ id: "id-APP-4", projectId: "p", key: "APP-4", title: "Leftover branch", status: "todo", priority: "high", difficulty: "med", kind: "feature", labels: [], scopes: [], inbox: false, description: "", acceptanceCriteria: "", automationReady: true, holdReason: null, readiness: [], blockedBy: [], blocks: [], createdAt: new Date().toISOString() });
    return Response.json(state);
  };
  // An icon button wherever the hold is stated, named by its tooltip.
  const buttons = (scope) => [...scope.querySelectorAll("button.investigate")];
  const named = (b) => b.textContent.trim() === "" && b.querySelector(".icon-search") && b.getAttribute("aria-label") === "Investigate and fix in T3" && b.dataset.tip === "Investigate and fix in T3";
  const rowOf = (key) => [...root.querySelectorAll(".held")].find(row => row.querySelector(".key")?.textContent === key);
  try {
    operations.value = [];
    applyState({ ...state, status: { ...state.status, upNext: { ...state.status.upNext, held } } }, true);
    render(null, root);
    render(html`<${Operations} /><${UpNext} limit=${Infinity} /><${TicketPanel} /><${Confirmation} />`, root);
    await settle();
    const [button] = buttons(root);
    assert(buttons(root).length === 1 && buttons(rowOf("APP-4")).length === 1 && !buttons(rowOf("APP-5")).length, "only the row held by earlier work offers Investigate and fix");
    assert(named(button), "Investigate and fix is an icon-only search button named by its tooltip");
    const b = button.getBoundingClientRect();
    assert(b.left >= 0 && b.right <= innerWidth && b.height >= (matchMedia("(pointer: coarse)").matches ? 44 : 32), `the button fits the viewport with a usable target: ${b.width}x${b.height}`);
    assert(document.documentElement.scrollWidth <= innerWidth, "the held list has no horizontal overflow");
    openTicket("APP-4");
    await until(() => document.querySelector("dialog.ticket-panel[open] .ticket-line")); await settle();
    const panel = document.querySelector("dialog.ticket-panel[open]");
    // The panel says what holds the ticket and what was found; the same icon button is in its bar, with its other actions.
    const fix = () => [...panel.querySelectorAll(".panel-bar button.investigate")];
    assert(panel && fix().length === 1 && buttons(panel).length === 1 && panel.textContent.includes("Held back: Existing Git branch references this ticket") && panel.querySelector(".ticket-callout code")?.textContent === "feat/APP-4-old", "the ticket panel names the hold and the branch found, and offers Investigate and fix");
    const p = fix()[0].getBoundingClientRect();
    assert(p.left >= 0 && p.right <= innerWidth, "the panel's button fits the viewport");
    fix()[0].click(); await settle();
    const confirm = [...document.querySelectorAll("dialog[open]")].find(d => d.textContent.includes("Investigate APP-4 in T3?"));
    assert(confirm && !posts.length, "starting asks for confirmation before any request");
    byText("button", "Start run", confirm).click();
    await until(() => posts.length); await settle();
    assert(posts.length === 1 && posts[0][0] === "/api/tickets/APP-4/reconcile", `the request names the ticket in its address: ${posts[0]?.[0]}`);
    assert(posts[0][1].reconcile === true && posts[0][1].ticket === "APP-4" && posts[0][1].model === "auto" && posts[0][1].overrideLimits === true, `the request is a reconcile start that waits on no limit: ${JSON.stringify(posts[0][1])}`);
    await until(() => !rowOf("APP-4")); await settle();
    assert(!rowOf("APP-4"), "a pending request replaces the held row");
    assert(!fix().length && panel.textContent.includes("A request for this ticket is already pending."), "a pending request takes the panel's button away with the reason");
    assert(root.querySelector(".operation")?.textContent.includes("Investigate APP-4"), "the request row names the investigation");
    release();
    await until(() => operations.value.every(op => op.state === "done")); await settle();
    assert(root.querySelector(".operation")?.textContent.includes("already has an open run"), "a refusal is ordinary request feedback");
  } finally { release(); closeTicket(); window.fetch = oldFetch; operations.value = []; }
  return { passed: true, viewport: [innerWidth, innerHeight], coarse: matchMedia("(pointer: coarse)").matches };
}

// Tickets of a project left out of automatic work sit in their own list, start from it, and follow the same filters.
async function showManual() {
  await showProjects();
  const { upNext } = filterState.status;
  status.value = { ...status.value, jobs: [], upNext: { ...upNext, tickets: upNext.tickets.filter(t => t.projectId === "p"), held: upNext.held.filter(t => t.projectId === "p"),
    manual: { tickets: upNext.tickets.filter(t => t.projectId === "q"), held: upNext.held.filter(t => t.projectId === "q") } } };
  await settle();
}
// Tickets Kanvil holds sit under Held back in both lists: every hold in one group with its own words, cut to two lines.
async function showHolds() {
  await showManual();
  const { upNext } = status.value, hold = (n, extra) => ({ key: `APP-${n}`, projectId: "p", title: `Held ticket ${n}`, labels: ["bug"], difficulty: "med", priority: "high", automationReady: false, reason: "On hold", ...extra });
  status.value = { ...status.value, upNext: { ...upNext,
    onHold: [hold(6, { holdReason: "Waits for the owner's decision on the new layout." }), hold(7, { holdReason: `${"Needs a signed build before anyone can check this on a phone. ".repeat(30)}${"x".repeat(170)}` }), hold(8, { reason: "Agent work is not enabled" }), hold(9, { holdReason: "Its Epic is paused.", epicId: "launch" })],
    manual: { tickets: [], held: [], onHold: [hold(10, { key: "WEB-10", projectId: "q", labels: [], holdReason: "Waits for a credential." })] } } };
  await settle();
}
async function holds() {
  const oldFetch = window.fetch, oldUrl = location.href;
  const groups = () => [...root.querySelectorAll(".queue-list .fold")].map(list => [list.querySelector("summary").firstChild.textContent, ...[...list.querySelectorAll(".held-group")].map(g => `${g.querySelector(".held-reason").firstChild.textContent}=${[...g.querySelectorAll(".key")].map(k => k.textContent)}`)].join("|"));
  try {
    await showHolds();
    assert(groups().join(" / ") === "Up next|Already owned=APP-4|On hold=APP-6,APP-7|Agent work is not enabled=APP-8 / Manual only|On hold=WEB-10", `holds share one group in each list: ${groups().join(" / ")}`);
    const row = key => [...root.querySelectorAll(".held")].find(r => r.querySelector(".key").textContent === key), note = key => row(key).querySelector(".held-note");
    assert(note("APP-6").textContent === "Waits for the owner's decision on the new layout." && !note("APP-8"), "a ticket on hold says why under its title");
    const line = parseFloat(getComputedStyle(note("APP-7")).lineHeight), height = note("APP-7").getBoundingClientRect().height;
    assert(height > line * 1.5 && height <= line * 2 + 1, `a long reason takes two lines: ${height} of ${line}`);
    assert(note("APP-6").getBoundingClientRect().top >= row("APP-6").querySelector(".row-body > span").getBoundingClientRect().bottom - 1, "the reason sits under the title");
    assert(row("APP-6").querySelector(".meta").getBoundingClientRect().left === row("APP-8").querySelector(".meta").getBoundingClientRect().left, "the facets under a reason line up with the other rows");
    assert(document.documentElement.scrollWidth <= innerWidth && [...root.querySelectorAll(".held-ticket")].every(a => a.getBoundingClientRect().right <= innerWidth), "long reasons fit the viewport");
    assert(root.querySelector(".queue-summary").textContent.includes("6 held"), `the held count covers these rows: ${root.querySelector(".queue-summary").textContent}`);
    await openFilters(); await pickFilter("Project", "Beta"); await closeFilters();
    assert(heldKeys() === "WEB-10", `the project filter covers rows on hold: ${heldKeys()}`);
    window.fetch = async url => url === "/api/tickets/WEB-10" ? Response.json({ id: "t10", key: "WEB-10", projectId: "q", title: "Held ticket 10", description: "Body", acceptanceCriteria: "", status: "todo", priority: "high", difficulty: "med", labels: [], automationReady: false, holdReason: "Waits for a credential.", readiness: ["Ticket is on hold"], blockedBy: [], blocks: [], epicId: null, epic: null, url: null, createdAt: new Date().toISOString(), inbox: false }) : Response.json([]);
    render(html`<${Views} /><${TicketPanel} />`, root); await settle();
    row("WEB-10").querySelector(".held-ticket").click(); await until(() => document.querySelector(".ticket-panel .facts"));
    const facts = document.querySelector(".ticket-panel .facts").textContent;
    assert(facts.includes("Held back: On hold") && facts.split("Waits for a credential.").length === 2, `the panel gives the whole reason once: ${facts}`);
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { closeTicket(); window.fetch = oldFetch; window.history.replaceState(null, "", oldUrl); }
}
// Run on a held ticket, in its row or its panel, asks for the answer that clears the hold before anything is sent.
async function answerHolds() {
  const oldFetch = window.fetch, oldUrl = location.href, dispatches = [];
  const asked = () => [...document.querySelectorAll("dialog[open]:not(.ticket-panel):not(.closing)")].at(-1), submit = () => byText("button", "Answer and run", asked());
  const type = async (text) => { const box = asked().querySelector("textarea"); box.value = text; box.dispatchEvent(new Event("input", { bubbles: true })); await settle(); };
  const press = async (name, within = root) => { [...within.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === name).click(); await until(asked); await settle(); };
  const fits = () => {
    const box = asked().getBoundingClientRect(), actions = [...asked().querySelectorAll(".dialog-actions button")].map((b) => b.getBoundingClientRect()), body = asked().querySelector(".dialog-body");
    assert(box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight && body.scrollWidth <= body.clientWidth, `the dialog fits ${innerWidth} by ${innerHeight}`);
    assert(actions.every((b) => b.bottom <= innerHeight && (!matchMedia("(pointer: coarse)").matches || b.height >= 44)), `the actions stay in view at full touch size: ${actions.map((b) => b.height)}`);
    asked().querySelector("textarea").scrollIntoView({ block: "nearest" });
    assert(asked().querySelector("textarea").getBoundingClientRect().bottom <= actions[0].top, "the answer box scrolls clear of the actions");
  };
  try {
    await showHolds(); setSessionProvider("codex"); setSessionOverrides(["idle"]);
    render(html`<${Views} /><${TicketPanel} /><${Confirmation} />`, root); await settle();
    window.fetch = async (url, init) => {
      if (url === "/api/dispatch") { const input = JSON.parse(init.body); dispatches.push(input); return Response.json({ id: init.headers["Idempotency-Key"], input, state: "done", result: { data: { reason: "hold-changed" } } }); }
      return url === "/api/tickets/WEB-10" ? Response.json({ id: "t10", key: "WEB-10", projectId: "q", title: "Held ticket 10", description: "Body", acceptanceCriteria: "", status: "todo", priority: "high", difficulty: "med", labels: [], automationReady: false, holdReason: "Waits for a credential.", readiness: ["Ticket is on hold"], blockedBy: [], blocks: [], epicId: null, epic: null, url: null, createdAt: new Date().toISOString(), inbox: false }) : Response.json([]);
    };
    const reason = status.value.upNext.onHold.find((h) => h.key === "APP-7").holdReason;
    assert(reason.length > 1900 && ![...root.querySelectorAll(".held")].find((r) => r.querySelector(".key").textContent === "APP-4").querySelector('[aria-label^="Run "]'), "earlier work is investigated, not answered");
    const run = root.querySelector('[aria-label="Run APP-7 now"]');
    assert(run && (!matchMedia("(pointer: coarse)").matches || run.getBoundingClientRect().height >= 44), "a held ticket has a Run button at full touch size");
    await press("Run APP-7 now");
    assert(asked().querySelector("blockquote").textContent === reason && asked().querySelector(".dialog-body").scrollTop === 0, "the dialog gives the whole reason from its start");
    assert(matchMedia("(pointer: coarse)").matches || document.activeElement === asked().querySelector("textarea"), "a keyboard can type at once");
    fits();
    await type("  "); assert(submit().disabled, "a hold needs an answer");
    await type("Use build 12."); assert(!submit().disabled, "an answer can be sent");
    byText("button", "Cancel", asked()).click(); await until(() => !asked()); await settle();
    assert(!dispatches.length, "cancelling sends nothing");
    await press("Run APP-7 now");
    assert(asked().querySelector("textarea").value === "Use build 12.", "a cancelled answer is kept");
    submit().click(); await until(() => dispatches.length === 1); await settle();
    assert(JSON.stringify(dispatches[0]) === JSON.stringify({ ticket: "APP-7", model: "auto", overrideLimits: ["idle"], provider: "codex", answer: { text: "Use build 12.", holdReason: reason, automationReady: false } }), `the answer starts the ticket with the page's options: ${JSON.stringify(dispatches[0])}`);
    setSessionOverrides(["idle", "reserve", "labels", "providers"]); await settle();
    await press("Run APP-8 now");
    assert(!asked().querySelector("blockquote") && !submit().disabled, "a ticket that is only not enabled needs no answer");
    assert(asked().textContent.includes("without idle, quota reserve, label or provider limits"), "one dialog also covers overriding every limit");
    fits(); submit().click(); await until(() => dispatches.length === 2);
    assert(dispatches[1].answer.text === "" && dispatches[1].answer.holdReason === null && !asked(), "an empty answer is sent as one");
    [...root.querySelectorAll(".held-ticket")].find((a) => a.querySelector(".key").textContent === "WEB-10").click(); await until(() => document.querySelector(".ticket-panel .facts"));
    await press("Run now", document.querySelector(".ticket-panel"));
    assert(asked().querySelector("blockquote").textContent === "Waits for a credential.", "the ticket panel asks the same way");
    await type("It is in the vault."); submit().click(); await until(() => dispatches.length === 3);
    assert(dispatches[2].ticket === "WEB-10" && dispatches[2].answer.text === "It is in the vault.", "and sends the same request");
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { finishConfirmation(); closeTicket(); window.fetch = oldFetch; operations.value = []; setSessionProvider("auto"); setSessionOverrides([]); window.history.replaceState(null, "", oldUrl); }
}
// Your queue, Up next and Manual only each close from their title bar and stay closed when the page is drawn again.
async function showLists() {
  await showManual();
  status.value = { ...status.value, plans: [{ id: "queued-run", queued: true, state: "active", model: "auto", overrideLimits: [], tickets: [], target: { ...ticket(8), blockedBy: [] } }] };
  await settle();
}
async function foldLists() {
  const oldUrl = location.href, lists = () => [...root.querySelectorAll(".queue-list > .fold")], stored = () => localStorage.getItem("factoryEpicGroups");
  const state = () => lists().map(l => `${l.querySelector("summary").firstChild.textContent}:${l.open}`).join();
  try {
    await showLists();
    assert(state() === "Your queue:true,Up next:true,Manual only:true", `every list starts open: ${state()}`);
    for (const list of lists()) {
      const bar = list.querySelector("summary"), box = bar.getBoundingClientRect();
      assert(box.height > 0 && (!matchMedia("(pointer: coarse)").matches || box.height >= 44), `the title bar shows at every width and is a full touch target: ${box.height}`);
      bar.click(); await settle();
    }
    assert(state() === "Your queue:false,Up next:false,Manual only:false" && queueKeys(), "each title bar closes its own list");
    assert(lists().every(l => l.querySelector("summary small").textContent), "a closed list still shows its count");
    lists()[1].querySelector("summary").click(); await settle();
    await showLists();
    assert(state() === "Your queue:false,Up next:true,Manual only:false", `lists stay as the owner left them: ${state()}`);
    for (const list of lists()) if (!list.open) { list.querySelector("summary").click(); await settle(); }
    assert(stored() === "[]", `opened lists are forgotten: ${stored()}`);
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { window.history.replaceState(null, "", oldUrl); }
}
async function manualOnly() {
  const oldFetch = window.fetch, oldUrl = location.href, dispatches = [];
  const sections = () => [...root.querySelectorAll(".queue-list .section")].map(s => [s.querySelector("summary").firstChild.textContent, [...s.querySelectorAll(".next .key, .held .key")].map(k => k.textContent).join()].join(":"));
  try {
    setSessionProvider("auto"); setSessionOverrides([]);
    await showManual();
    assert(sections().join(" ") === "Up next:APP-1,APP-3,APP-4 Manual only:WEB-2,WEB-5", `each project's tickets sit in their own list: ${sections()}`);
    assert(document.documentElement.scrollWidth <= innerWidth, "the lists fit the viewport");
    window.fetch = async (url, init) => {
      if (url !== "/api/dispatch") return oldFetch(url, init);
      const input = JSON.parse(init.body); dispatches.push(input);
      return Response.json({ id: init.headers["Idempotency-Key"], input, state: "done", result: { data: { reason: "quota-exhausted" } } });
    };
    byText("button", "Run WEB-2 now").click(); await until(() => dispatches.length);
    assert(dispatches[0].ticket === "WEB-2", "Run starts the ticket");
    window.fetch = oldFetch; await showManual();
    await openFilters(); await pickFilter("Project", "Beta"); await closeFilters();
    assert(sections()[1] === "Manual only:WEB-2,WEB-5" && filterButton().textContent.trim() === "1", "the project filter offers and keeps the manual project");
    await openFilters(); await pickFilter("Project", "Beta"); await pickFilter("Project", "Alpha"); await closeFilters();
    assert(sections().join() === "Up next:APP-1,APP-3,APP-4", "a list with nothing to show is left out");
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { window.fetch = oldFetch; operations.value = []; window.history.replaceState(null, "", oldUrl); }
}

async function paging() {
  await showProjects();
  const held = Array.from({ length: 63 }, (_, i) => ({ ...ticket(i + 10), reason: i < 58 ? "Already owned" : "Needs classification" }));
  status.value = { ...status.value, upNext: { ...filterState.status.upNext, held } };
  await settle();
  const count = () => root.querySelectorAll(".held").length;
  assert(count() === 60, `expected 60 held rows across reasons, got ${count()}`);
  assert([...root.querySelectorAll(".held-reason small")].map(el => el.textContent).join() === "58,5", "counts include rows beyond the window");
  const more = [...root.querySelectorAll("button")].find(el => el.textContent.trim() === "Show 3 more of 3");
  more.click(); await settle();
  assert(count() === 63 && !more.isConnected, "the last page completes the second group");
}
window.queueTests = { editEpicFromMenu, paging, showManual, manualOnly, showHolds, holds, answerHolds, showLists, foldLists, queueViews, epicMembers, countTabs, showEpicMembers, epicProjects, showEpicLabels, epicLabels, epicGroups, keepViews, keptViews, clockTick, investigate, showOrder, reorder, showQueued, hold, epics, epicPanel: epicPanelTest, showEpics, phoneHeader, readiness, run, layout, show, showProjects, runProjects, projectOrder, openFilters, pickFilter, closeFilters, progress, runsControls, showRuns, runsHistory, runsHeader, queueTransitions };
await show();


async function readiness() {
  await show(Infinity);
  const tickets = [
    { ...ticket(1), automationReady: true, labels: [] },
    { ...ticket(2), automationReady: false, labels: ['sf'] },
    { ...ticket(3), labels: ['sf'] },
  ];
  const update = rows => { status.value = { ...state.status, upNext: { ...state.status.upNext, tickets: rows } }; };
  update(tickets); await settle();
  const rows = () => [...root.querySelectorAll('.next')];
  const icon = row => row.querySelector('[role="img"][aria-label="Automation ready"]');
  assert(icon(rows()[0])?.closest('[data-tip="Automation ready"]'), 'native ready ticket has one named icon and tooltip');
  assert(!icon(rows()[1]) && !icon(rows()[2]), 'false or missing native readiness is not inferred from labels');
  update(tickets.map(t => ({ ...t, automationReady: t.id !== 't1' }))); await settle();
  assert(!icon(rows()[0]) && icon(rows()[1]) && icon(rows()[2]), 'live native updates replace readiness symbols');
  assert(document.documentElement.scrollWidth <= innerWidth, 'readiness symbols fit the viewport');
  update(tickets); await settle();
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
