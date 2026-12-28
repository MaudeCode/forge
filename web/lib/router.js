// Path-based routing on the History API. The server returns index.html for any extensionless path.
import { signal, computed, useState, useLayoutEffect, useRef } from "./h.js";
import { ticketKey } from "./format.js";

// The sidebar's groups: [path, name, icon, SF Symbol for the iPhone app]. PAGES is the same list flat, for route matching.
export const NAV = [
  ["Work", [["/", "Now", "home", "house"], ["/queue", "Queue", "checklist", "checklist"], ["/runs", "Runs", "play", "play.circle"], ["/sources", "Sources", "inbox", "tray"]]],
  ["Upkeep", [["/activity", "Log", "pulse", "waveform.path.ecg"], ["/cleanup", "Storage", "trash", "trash"], ["/settings", "Settings", "gear", "gearshape"]]],
];
// Controls is the fifth compact destination. Desktop already lists its destinations individually.
export const CONTROLS = ["/controls", "Controls", "kebab", "slider.horizontal.3"];
export const PAGES = [...NAV.flatMap(([, pages]) => pages), CONTROLS];
export const TABS = [...NAV[0][1], CONTROLS];
// The pages Controls lists because no tab opens them.
export const MORE_PAGES = PAGES.filter(page => !TABS.includes(page));
// The count a tab carries, on the web and in the iPhone app.
export const tabBadge = (path, { needsCount = 0, waitingCount = 0, issueCount = 0 }) => ({ "/": needsCount, "/runs": waitingCount, "/controls": issueCount })[path] ?? 0;

// Page actions open existing web routes. The native rail renders the current list beside its stable tabs.
const startRun = { path: "/start/new", name: "Start a run", symbol: "play.fill" };
export const RAIL_ACTIONS = { "/": [startRun], "/runs": [startRun] };

// Only a wrapper that can invoke in-place commands enables this capability.
export const railCommandsEnabled = signal(false);
export const nativeFiltersEnabled = signal(false);
export const railCommands = signal([]);
export function useRailCommand(eligible, key, name, symbol, invoke, { badge = 0, disabled = false, editFilters } = {}) {
  const enabled = railCommandsEnabled.value && eligible;
  const scope = route.value.path + search.value;
  const callback = useRef(invoke);
  callback.current = invoke;
  const editor = useRef(editFilters);
  editor.current = editFilters;
  const hasEditor = !!editFilters;
  useLayoutEffect(() => {
    if (!enabled) return;
    const command = { path: `${scope}#${key}`, scope, name, symbol, badge, disabled, invoke: () => callback.current() };
    if (hasEditor) command.editFilters = draft => editor.current(draft);
    // One command per path: the newest registration replaces any copy a missed cleanup left behind,
    // so the rail never shows duplicates or sends a tap to a view that has unmounted.
    railCommands.value = [...railCommands.peek().filter(item => item.path !== command.path), command].sort((a, b) => a.path.localeCompare(b.path));
    return () => { railCommands.value = railCommands.peek().filter(item => item !== command); };
  }, [enabled, scope, key, name, symbol, badge, disabled, hasEditor]);
  return enabled;
}

// Resolve a path to { page, param }. Unknown paths fall back to Now.
export function match(href) {
  const [path] = href.split("?");
  const query = href.slice(path.length + 1);
  if (path === startRun.path) return { page: path, path };
  if (path === "/start") {
    const tickets = new URLSearchParams(query).getAll("ticket");
    return { page: path, param: tickets.length === 1 ? ticketKey(tickets[0]) : "", path };
  }
  // Settings has one tab per area; the bare address opens the first.
  const settings = path.match(/^\/settings(?:\/(projects|models|limits|notifications|sources|repair|tokens))?$/);
  if (settings) return { page: "/settings", param: settings[1] ?? "projects", path };
  const run = path.match(/^\/runs\/([\w-]+)$/);
  if (run) return { page: "/runs/:id", param: run[1], path };
  return PAGES.some(([p]) => p === path) ? { page: path, param: null, path } : { page: "/", param: null, path: "/" };
}

// Pages that moved: an old address lands on its new place, keeping any other query it carried.
export function moved(href) {
  const [path] = href.split("?"), query = new URLSearchParams(href.slice(path.length + 1));
  const to = (target, ...drop) => {
    for (const key of drop) query.delete(key);
    const rest = query.toString();
    return rest ? `${target}${target.includes("?") ? "&" : "?"}${rest}` : target;
  };
  if (path === "/session-tickets") return to("/queue?origin=sessions");
  if (path === "/runs" && query.get("state") === "next") return to("/queue", "state");
  if (path === "/runs" && query.get("state") === "epics") return to("/queue?view=epics", "state");
  if (path === "/triage") return to("/sources");
  if (path === "/upstream") return to("/sources?view=upstream");
  if (path === "/projects") return to("/settings/projects");
  if (path === "/models") return to("/settings/models");
  if (path === "/capacity") return to("/settings/limits");
  return href;
}
const current = () => (globalThis.location?.pathname ?? "/") + (globalThis.location?.search ?? "");
// What scrolls the page: the document in a browser tab, the pane beside the sidebar in the installed app (see style.css).
export const pageScroller = () => { const pane = document.querySelector(".shell.phone, .shell > .content"); return pane && getComputedStyle(pane).overflowY === "auto" ? pane : window; };
// An old address typed, bookmarked or reached by Back is rewritten in place.
const settle = () => { const here = current(), there = moved(here); if (there !== here) history.replaceState(history.state, "", there); return there; };
export const route = signal(match(globalThis.location ? settle() : "/"));
// The query of the current address, for pages whose view is part of it.
export const search = signal(globalThis.location?.search ?? "");

// The list owns the toolbar while a selected run is beside it. Keep the actual
// detail URL for command scope and Back, including the list's filters.
export function runsBeside() {
  const split = document.querySelector(".runs-split");
  return !!split && getComputedStyle(split).display === "grid";
}
export const railRunsSplit = signal(false);
export const railPage = computed(() => route.value.page === "/runs/:id" && railRunsSplit.value ? "/runs" : route.value.path);

// Remember presentation state, never drafts, outstanding actions or selection for a bulk operation.
// Each view's state and each tab's last address outlive a reload, so the installed app reopens its lists as they
// were left. Reading positions stay in memory. The shell clears both on sign-out. Switching tabs still mounts only
// one data consumer.
const VIEWS = "factoryViews";
let serialized;
const saved = (() => {
  try {
    serialized = globalThis.localStorage?.getItem(VIEWS);
    return JSON.parse(serialized ?? "null");
  } catch { return null; }
})();
const entries = (value) => value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
const views = new Map(entries(saved?.views));
const tabs = new Map();
for (const [key, address] of entries(saved?.tabs)) {
  if (typeof address !== "string") continue;
  const href = moved(address), { path } = match(href);
  if (path !== href.split("?")[0] || !PAGES.some(([page]) => page === path)) continue;
  if (key.startsWith("/") && key !== path) continue;
  tabs.set(key, { href });
}
const saveViews = () => {
  const value = { views: Object.fromEntries(views), tabs: Object.fromEntries([...tabs].map(([key, { href }]) => [key, href])) };
  try {
    const next = JSON.stringify(value);
    if (next === serialized) return;
    globalThis.localStorage?.setItem(VIEWS, next);
    serialized = next;
  } catch { /* private window: the views last until reload */ }
};
export function forgetViews() {
  views.clear(); tabs.clear(); serialized = undefined; panelOrigin = undefined;
  try { globalThis.localStorage?.removeItem(VIEWS); } catch { /* nothing stored */ }
}
export function useViewState(key, initial, { restore = true } = {}) {
  const [value, set] = useState(() => restore && views.has(key) ? views.get(key) : initial);
  useLayoutEffect(() => { views.set(key, value); saveViews(); }, [key, value]);
  return [value, set];
}

// Record the visible row as well as the offset. Inserts and a change of width both move rows.
const rowSelector = "main:not([hidden]) [data-anchor]";
const listPane = () => {
  const runs = document.querySelector(".runs-list");
  return runs && getComputedStyle(runs).overflowY === "auto" && runs.clientHeight ? runs : pageScroller();
};
function readingPosition(preferred) {
  const pane = listPane(), top = scrollTop(pane);
  const anchor = preferred?.closest("[data-anchor]") ?? (top && Array.from(document.querySelectorAll(rowSelector))
    .find(row => row.getBoundingClientRect().bottom > 0));
  return anchor ? { top, key: anchor.dataset.anchor, y: anchor.getBoundingClientRect().top } : { top };
}
function restorePosition(saved) {
  if (!saved) return;
  const pane = listPane();
  const row = saved.key && document.querySelector(`${rowSelector}[data-anchor="${CSS.escape(saved.key)}"]`);
  const top = row ? scrollTop(pane) + row.getBoundingClientRect().top - Math.min(saved.y, innerHeight - 64) : saved.top;
  pane.scrollTo(0, Math.max(0, top));
}
export function visitTab(path) {
  const from = route.peek().page;
  // A tab tap from detail returns to its list. A re-tap on the list scrolls to its start.
  if (from === path && (ticketPanel.peek() || epicPanel.peek())) {
    if (ticketPanel.peek()) closeTicket();
    else closeEpic();
    return;
  }
  if (from === path) return listPane().scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  visitView(TABS.some(([key]) => key === from) ? from : null, path);
}

// Snapshot the list while its rows are still visible. Never store the detail URL
// as a tab destination, even when the detail and its list share a split pane.
function rememberView(key, row) {
  const url = new URL(location.href);
  for (const param of ["ticket", "epic", "open"]) url.searchParams.delete(param);
  tabs.set(key, { href: url.pathname + url.search, position: readingPosition(row) });
  saveViews();
}

// The address a tab opens: the one it was left at, else `href`.
// `carry` rewrites it, as the Queue views do to keep the filters they share.
export const viewAddress = (to, href = to, carry = (address) => address) => carry(tabs.get(to)?.href ?? href);
// Only explicit tab changes restore an address. Deep links always open as supplied.
export function visitView(from, to, href, carry) {
  if (from) rememberView(from);
  const saved = tabs.get(to), target = viewAddress(to, href, carry);
  navigate(target);
  if (saved) requestAnimationFrame(() => { if (current() === target) restorePosition(saved.position); });
}

// A side panel is addressed by a query parameter on any page except the launch link, which owns `ticket`.
// Opening adds a history entry, so Back steps out of the panel; the page under it does not move.
const panels = [];
function panel(name, parse) {
  const mark = `${name}Panel`;
  const read = (href) => { const [path] = href.split("?"); return path === "/start" ? "" : parse(new URLSearchParams(href.slice(path.length + 1)).get(name) ?? "") || ""; };
  const value = signal(read(current()));
  const address = (key) => {
    const url = new URL(location.href);
    if (key) url.searchParams.set(name, key); else url.searchParams.delete(name);
    return url.pathname + url.search;
  };
  panels.push((href) => { value.value = read(href); });
  return {
    value,
    // Each open is a history entry that records how many of this panel's entries lead to it, so a ticket opened from
    // inside another is one Back away from the first, and Close leaves the panel in one step however deep it went.
    // A panel reached by its address (a link, a typed URL) has no page under it; the first open over it gives it one.
    open(key) {
      let depth = value.value ? Number(history.state?.[mark]) || 0 : 0;
      if (value.value && !depth) { const here = address(value.value); history.replaceState(history.state, "", address("")); history.pushState({ [mark]: (depth = 1) }, "", here); }
      history.pushState({ [mark]: depth + 1 }, "", address(key));
      search.value = location.search;
      value.value = key;
    },
    close() {
      if (!value.value) return;
      const depth = Number(history.state?.[mark]) || 0;
      if (depth) return history.go(-depth);
      history.replaceState(null, "", address(""));
      search.value = location.search;
      value.value = "";
    },
  };
}
// A click the browser keeps for itself: a new tab, a new window, a download, or a middle click.
export const isModifiedClick = (e) => !!(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button);
// A link that opens a panel on a plain click; a modified or middle click keeps the link's own address.
// A panel link inside a row keeps the click, so the row's own link does not open over it.
let panelOrigin;
export function restorePanelOrigin() {
  if (!panelOrigin || ticketPanel.peek() || epicPanel.peek()) return;
  const saved = panelOrigin;
  panelOrigin = null;
  if (route.peek().path === saved.path) restorePosition(saved.position);
}
const panelClick = (open) => (key) => key ? (e) => {
  if (isModifiedClick(e)) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.currentTarget.closest("main")) panelOrigin = { path: route.peek().path, position: readingPosition(e.currentTarget) };
  open(key);
} : undefined;
// ?ticket=KEY is one ticket; ?epic=ID is an Epic, which stays under a ticket opened from it.
const ticket = panel("ticket", ticketKey), epic = panel("epic", (id) => /^[\w-]{1,64}$/.test(id) && id);
export const ticketPanel = ticket.value, openTicket = ticket.open, closeTicket = ticket.close, ticketClick = panelClick(ticket.open);
export const epicPanel = epic.value, closeEpic = epic.close, epicClick = panelClick(epic.open);

const scrollTop = (pane) => pane === window ? window.scrollY : pane.scrollTop;

export function navigate(href, replace = false, keepScroll = false, runLink) {
  href = moved(href);
  const query = href.includes("?") ? href.slice(href.indexOf("?") + 1) : "";
  const next = match(href);
  const target = next.path + (query ? `?${query}` : "");
  const here = current();
  if (target !== here) {
    let entry = null;
    const parent = route.peek().path;
    const railAction = RAIL_ACTIONS[railPage.peek()]?.some(action => action.path === target);
    if (!replace && (next.page === "/runs/:id" || railAction)) {
      // A tab switch from the run or composer skips Back, so remember its parent here.
      if (TABS.some(([path]) => path === parent)) rememberView(parent, runLink);
      const runReturn = { detail: target, top: scrollTop(pageScroller()) };
      if (runLink) runReturn.rowY = runLink.getBoundingClientRect().top;
      history.replaceState({ ...history.state, runReturn }, "", here);
      entry = railAction ? { railParent: railPage.peek() } : { runParent: here };
    }
    history[replace ? "replaceState" : "pushState"](entry, "", target);
  }
  route.value = next;
  search.value = location.search;
  for (const sync of panels) sync(target);
  if (!keepScroll) pageScroller().scrollTo(0, 0);
}
globalThis.addEventListener?.("popstate", () => {
  const previous = route.peek().path + search.peek(), here = settle();
  route.value = match(here);
  search.value = location.search;
  for (const sync of panels) sync(here);
  const saved = history.state?.runReturn;
  if (saved?.detail === previous && Number.isFinite(saved.top)) {
    // The list is still hidden until the router's render commits on compact screens.
    requestAnimationFrame(() => {
      if (current() !== here) return;
      const pane = pageScroller();
      const row = Number.isFinite(saved.rowY) && document.querySelector(`.runs-list .next-ticket[href="${CSS.escape(previous)}"]`);
      const rect = row && row.getClientRects()[0];
      const y = rect && Math.max(0, Math.min(saved.rowY, innerHeight - rect.height));
      pane.scrollTo(0, rect ? scrollTop(pane) + rect.top - y : saved.top);
    });
  }
});

// Both native Back and the web breadcrumb return through the entry that opened the run.
// A bookmark has no Forge parent, so it opens the Runs list in place.
export function runParentHref() {
  const parent = globalThis.history?.state?.runParent;
  if (typeof parent !== "string" || !parent.startsWith("/")) return null;
  const url = URL.parse(parent, location.href);
  return url?.origin === location.origin && !url.pathname.startsWith("//") ? url.pathname + url.search : null;
}
export function backFromRun(event) {
  if (event && isModifiedClick(event)) return;
  event?.preventDefault();
  if (runParentHref()) history.back();
  else navigate("/runs", true);
}

// A run chosen from the Runs list. Where the list and the run sit side by side, the list stays where it is scrolled;
// where the run replaces the list, the page starts at its top like any other navigation.
export const followRun = (event) => {
  if (isModifiedClick(event)) return;
  event.preventDefault();
  navigate(event.currentTarget.getAttribute("href"), false, runsBeside(), event.currentTarget);
};
// Click handler for internal links: same-tab navigation without a reload.
export const follow = (event) => {
  if (isModifiedClick(event)) return;
  event.preventDefault();
  navigate(event.currentTarget.getAttribute("href"));
};
