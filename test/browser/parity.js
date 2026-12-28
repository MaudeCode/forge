// Observe real event registrations on a fresh mount, inside one disposable page.
import { settle, swipeLeft, until } from "./search.js";
import * as router from "../../web/lib/router.js";
import * as store from "../../web/lib/store.js";

const fixtureAPI = name => window[(name === "session-tickets" ? "session" : name) + "Tests"];
const visible = el => el.getClientRects().length && !el.closest("details:not([open]) > div");
const label = el => (el.dataset.menuLabel || el.getAttribute("aria-label") || el.dataset.tip || el.textContent.trim())
  .replace(/\b[A-Z]+-\d+\b/g, ":key").replace(/example-\d+|fix-:key/g, ":folder")
  .replace(/PR #\d+/, "PR").replace(/^Open run \d+$/, "Open workflow run")
  .replace(/^Remove [\w-]+ from rank \d+$/, "Remove label from rank")
  .replace(/^Delete \d+ unused worktrees$/, "Delete unused worktrees")
  .replace(/^Start options: .+$/, "Start options").replace(/^Run Epic: .+$/, "Run Epic");
const actions = menu => [...menu.querySelectorAll("a[href],button,input[role=switch]")]
  .filter(el => !el.hidden && !el.closest(".next-more")).map(el => (el.disabled ? "!" : "") + label(el));

async function mount({ fixture, method = "show", args = [], state }) {
  const api = fixtureAPI(fixture);
  await api[method](...args);
  const one = selector => document.querySelector(selector);
  const request = { id: "request", input: { ticket: "APP-1", model: "auto" }, state: "uncertain", notReceived: true };
  if (["selected", "bulk", "storageSelection"].includes(state)) {
    one('button[aria-label="Select tickets"], button[aria-label="Select worktrees"]').click();
    await settle();
    one('.selection-bar input').click();
  }
  if (state === "expanded") {
    for (const summary of document.querySelectorAll("details:not([open]) > summary")) summary.click();
    await settle();
    for (const button of document.querySelectorAll(".epic button.next-toggle:enabled")) button.click();
  }
  if (state === "activity") {
    const [entry] = store.journal.value;
    store.statusSection("journal").value = [entry, { ...entry, id: 2, jobId: "j1" }];
    router.navigate("/activity");
  }
  if (state === "controls") router.navigate("/controls");
  if (state === "dirty") {
    const at = new Date().toISOString();
    store.statusSection("milestones").value = {
      feeds: { "pr.watch_wake": { mode: "webhook", checkedAt: at } },
      lastEvent: { name: "pr.watch_wake", label: "APP-1", jobId: "run-1", transport: "webhook", receivedAt: at },
    };
    store.set(["pollSeconds"], 15);
  }
  if (state === "origins") {
    const at = new Date().toISOString();
    store.statusSection("sessionTickets").value = { at, rows: [{ taskId: "id-APP-1", key: "APP-1", projectId: "p",
      labels: [], createdAt: at, sources: [{ threadId: "thread", title: "Session", at }] }] };
    store.statusSection("triageResults").value = [{ id: 1, time: at, kind: "triage", text: "IN-7 promoted",
      data: { ticket: "IN-7", ticketId: "id-IN-7", outcome: "promoted" }, promotedTicket: { taskId: "id-APP-1", key: "APP-1" } }];
  }
  if (state === "inspection") {
    // An inspect-only row already offers Check as its primary action. Only
    // an eligible row offers a separate Check again in the context menu.
    const group = one('.cleanup-row [aria-label="Delete example-6"]').closest(".cleanup-row-group");
    group.querySelector(".cleanup-open").click();
    await until(() => group.querySelector('[aria-label="Check: example-6"]'), "inspection controls");
    group.querySelector('[aria-label="Check: example-6"]').click();
    await until(() => group.querySelector('[aria-label="Check again: example-6"]'), "completed inspection");
  }
  if (state === "conflict") {
    const up = store.statusSection("upNext");
    up.value = { ...up.value, held: [{ key: "APP-4", projectId: "p", title: "Existing work", reason: "Existing branch", conflict: "artifacts" }] };
  }
  if (state === "issues") {
    store.operations.value = [{ ...request, origin: store.SESSION_ORIGIN }];
    store.issuesOpen.value = true;
    await until(() => one(".issues:popover-open .issue"), "request issue");
  }
  if (state === "requests" || state === "chain") {
    const tree = { tickets: [{ id: "t2", key: "APP-2", projectId: "p", blockedBy: [], runnable: true }] };
    store.operations.value = [request, { id: "choice", input: { ticket: "APP-3", model: "auto" }, state: "done",
      result: { data: { ticket: "APP-3", reason: "blocked-ticket-plan-required", tree } } }];
    if (state === "chain") store.showBlockedChoice("choice");
  }
  if (state === "tokens") {
    await fetch("/api/tokens", { method: "POST", body: JSON.stringify({ name: "fixture", permissions: [] }) });
    router.navigate("/settings/tokens");
    await until(() => one('[aria-label="Edit fixture"]'), "saved token");
  }
  if (state === "epicPanel") {
    const fetch = window.fetch;
    window.fetch = (url, init) => url === "/api/epics/launch"
      ? Promise.resolve(Response.json({ id: "launch", title: "Launch", status: "todo", comments: [], url: "https://tracker.example/epics/launch" }))
      : fetch(url, init);
    one('.epic a[href="?epic=launch"]').click();
    await until(() => one(".panel-bar"), "Epic actions");
  }
  if (state === "history") {
    const [run] = store.jobs.value;
    store.history.value = [{ ...run, id: "older", createdAt: new Date(Date.parse(run.createdAt) - 60000).toISOString() }];
    one('[aria-label="Ticket view"] [role=radio]:last-child').click();
    await until(() => one(".ticket-runs a"), "earlier run");
  }
  if (state === "result" || state === "deleting") {
    store.operations.value = [{ id: "delete", kind: "cleanup", input: { type: "remove", targets: [{ projectId: "p", path: "/workspace/worktrees/example-6" }] },
      state: state === "result" ? "failed" : "running" }];
  }
  await settle();
}

async function close(menu) {
  menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await until(() => !menu.matches(":popover-open"), "dismiss " + label(menu));
}

export async function observe(input) {
  const menus = new Set(), swipes = new Set();
  const prototype = Element.prototype;
  const { addEventListener, removeEventListener } = prototype;
  const descriptors = Object.getOwnPropertyDescriptors(prototype);
  for (const [hook, original, update] of [["addEventListener", addEventListener, "add"], ["removeEventListener", removeEventListener, "delete"]]) {
    prototype[hook] = function(type, ...rest) {
      if (type === "contextmenu") menus[update](this);
      if (type === "touchstart") swipes[update](this);
      return original.call(this, type, ...rest);
    };
  }
  try { await mount(input); }
  finally {
    for (const hook of ["addEventListener", "removeEventListener"]) {
      if (descriptors[hook]) Object.defineProperty(prototype, hook, descriptors[hook]);
      else delete prototype[hook];
    }
  }
  const found = new Set();
  const note = (kind, row, commands) => found.add([kind, row, ...new Set(commands)].join("|"));
  // A popover or modal owns the input until dismissed. Visiting another row
  // first would dismiss the very menu this state is meant to exercise.
  const scope = document.querySelector(".issues:popover-open, dialog[open]") ?? document;
  for (const row of [...menus].filter(row => scope.contains(row) && visible(row))) {
    const name = row.closest("nav") ? "navigation" : row.closest(".ticket-related") ? "related"
      : row.closest(".ticket-runs") ? "earlier" : row.classList[0] || row.localName;
    const root = row.matches("details") ? row.querySelector("summary") : row;
    const links = [...root.querySelectorAll("a[href]")].filter(link => {
      for (let p = link; p !== row; p = p.parentElement) if (menus.has(p)) return false;
      return visible(link);
    });
    for (const target of [root, ...links]) {
      if (target.dispatchEvent(new MouseEvent("contextmenu", { cancelable: true, bubbles: true }))) continue;
      const current = () => document.querySelector(".context-menu:popover-open");
      await until(current, "context menu for " + name);
      const menu = current();
      note(target === root ? "menu" : "link", name, actions(menu));
      await close(menu);
    }
  }
  for (const row of [...swipes].filter(row => scope.contains(row) && visible(row))) {
    swipeLeft(row);
    await settle();
    const menu = row.querySelector(".next-menu:popover-open");
    note("swipe", row.classList[0], menu ? actions(menu) : row.matches(".swiped") ? actions(row.querySelector(".next-actions")) : []);
    if (menu) await close(menu);
  }
  return [...found];
}

// Click every live segment, including tabs offered only to configured sessions.
// Re-read the control after navigation: the old list has unmounted.
export async function destinations({ fixture, path, group }) {
  router.railCommandsEnabled.value = true;
  router.nativeFiltersEnabled.value = true;
  const api = fixtureAPI(fixture);
  if (fixture === "session-tickets") await api.show();
  else await api.show(path);
  const choices = () => document.querySelectorAll(`[aria-label="${group}"] [role=radio]`);
  const count = group ? choices().length : 1;
  const visits = [];
  for (let i = 0; i < count; i++) {
    if (group) choices()[i].click();
    await settle();
    const { page, path } = router.route.value;
    const href = page === "/runs/:id" ? page : path + (["/queue", "/sources"].includes(page) ? location.search : "");
    const commands = () => router.railCommands.value.filter(c => c.scope === path + location.search);
    const keys = () => commands().map(c => c.path.split("#").at(-1));
    const found = keys();
    const select = commands().find(c => c.path.endsWith("#select"));
    if (select) {
      select.invoke();
      await settle();
      found.push(...keys());
    }
    visits.push({ href, page, commands: found });
  }
  return visits;
}
