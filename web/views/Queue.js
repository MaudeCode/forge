// Everything that can start: what the owner queued, the scheduler's Up next list, Epics, and the tickets that came
// from T3 sessions and inbox reports. The automatic queue and the owner's own stay visibly apart.
import { useState, html, useLayoutEffect } from "../lib/h.js";
import { queueTickets, queueHeld } from "../lib/format.js";
import { search, navigate, viewAddress, visitView } from "../lib/router.js";
import { statusSection, actions, busy, pendingRun, needSection } from "../lib/store.js";
import { ActionRow, Button, Mark, RowBody, Meta, SortableList, Segmented } from "../ui/index.js";
import { epicLists, EpicRow, openEpics, showGroupOf, matchEpics, Epics } from "../components/Epics.js";
import { carryListFilters, filtersIn, matchesRunFilters, useListFilters, QUEUE_ORDERS, EPIC_ORDERS, useListOrder, RunFilters } from "../components/ListFilters.js";
import { planName, CancelPlan, planProgress, Fold, PlanProviderDialog, QueuePage } from "../components/QueueShell.js";
import { narrowedBy, reportTickets, workingReports, ReadyReports, InboxReports } from "../components/Reports.js";
import { ticketTarget, PlanRows, RowActions, swipeActions, Operations, UpNext } from "../components/Rows.js";
import { SessionTickets } from "../components/SessionTickets.js";
import { forceStart, planProviderIcon, planProviderBadge, startOptions } from "../components/StartControls.js";

// What the owner started that waits for or holds slots: queued runs, chains and running Epics, in the order the
// scheduler offers them free slots. Dragging a row's handle, or the arrow keys on it, changes that order.
function Queued() {
  const plans = (statusSection("plans").value ?? []).filter((p) => p.state === "active");
  const [providerPlanId, setProviderPlanId] = useState(null);
  if (!plans.length) return null;
  const editingPlan = providerPlanId ? plans.find((p) => p.id === providerPlanId) ?? null : null;
  const epics = epicLists([]).open;
  const move = (from, to) => { const ids = plans.map((p) => p.id); ids.splice(to, 0, ...ids.splice(from, 1)); actions.orderPlans(ids); };
  // A queued run waits on a limit or on its model's allowance. Starting it now asks again with every limit overridden and
  // the page's provider and model choice; the scheduler replaces the queued run with that request.
  const startNow = (p) => forceStart(p.target.key);
  // Any item but the first can jump the line; a drag or the arrow keys on its handle place it exactly.
  const top = (p, i) => i > 0 && html`<${Button} variant="ghost" size="sm" icon="arrowUp" class="btn-icon next-run" label=${`Move ${planName(p)} to the top`} onClick=${() => move(i, 0)}><span class="next-action-label">Move to the top</span><//>`;
  const changeProvider = (p) => html`<${Button} variant="ghost" size="sm" icon=${planProviderIcon(p)} class="btn-icon next-run" label=${`Change provider for ${planName(p)}`} disabled=${busy.value} onClick=${() => setProviderPlanId(p.id)}><span class="next-action-label">Change provider</span><//>`;
  const item = (p, i) => {
    const options = html`${top(p, i)}${changeProvider(p)}`;
    if (p.epic) return html`<${EpicRow} epic=${epics.find((e) => e.id === p.id)} show=${() => true} menu extra=${options} />`;
    const key = p.target.key, label = p.queued ? `More actions for ${key}` : `More actions for the chain to ${key}`;
    const start = p.queued && html`<${Button} size="sm" icon="play" class="next-run" label=${`Start ${key} now: every limit overridden`} disabled=${busy.value || pendingRun(key)} onClick=${() => startNow(p)} />`;
    const rest = html`${options}<${CancelPlan} plan=${p} title=${p.queued ? `Cancel the queued run for ${key}?` : `Cancel the chain to ${key}?`} label=${p.queued ? "Cancel queued run" : "Cancel chain"} class="next-run" danger />`;
    const members = html`<${PlanRows} plan=${p} />`;
    return html`<${ActionRow} class="queued-run" label=${label} link=${ticketTarget(p.target)} openLabel="Open ticket" menu=${html`${start}${rest}`}>
      ${p.queued ? members : html`<div class="chain-row"><${Mark} label="Chain" /><${RowBody} title=${html`Chain to <b class="key">${key}</b>`}><${Meta} model=${planProviderBadge(p)}><span>${planProgress(p)}</span><//><//></div>`}
      <div class="next-actions">${start}<${RowActions} menu label=${label}>${rest}<//></div>
    <//>
    ${!p.queued && html`<div class="epic-tickets">${members}</div>`}`;
  };
  return html`<${Fold} id="queue.mine" class="queued" title="Your queue" count=${plans.length} hint=${plans.length > 1 && "The top row gets the next free slot. Drag a handle to reorder, or focus it and press the arrow keys."}>
    <${SortableList} label="Queued, in the order they start" items=${plans} keyOf=${planName} onMove=${move}
      render=${(p, i, grip) => html`<div class="queued-item" onTouchStart=${p.epic ? undefined : swipeActions}>${plans.length > 1 && grip}<div class="queued-body">${item(p, i)}</div></div>`} />
    <${PlanProviderDialog} plan=${editingPlan} onClose=${() => setProviderPlanId(null)} />
  <//>`;
}

// The view is in the address, so each one can be linked: /queue, ?view=epics, ?origin=sessions, ?origin=reports, ?origin=inbox.
const VIEWS = { next: "/queue", epics: "/queue?view=epics", sessions: "/queue?origin=sessions", reports: "/queue?origin=reports", inbox: "/queue?origin=inbox" };
export const queueView = (query) => {
  const q = new URLSearchParams(query), origin = q.get("origin");
  return q.get("view") === "epics" ? "epics" : ["sessions", "reports", "inbox"].includes(origin) ? origin : "next";
};

export function Queue() {
  const view = queueView(search.value);
  // A link that names one Epic (`&open=ID`, as Now's rows do) shows that Epic's tickets and closes the others;
  // the name then leaves the address, so the Epic's toggle and a reload behave as on any other visit. It happens
  // before the page is drawn, so the list never shows closed first.
  useLayoutEffect(() => {
    const q = new URLSearchParams(search.value), id = q.get("open");
    if (!id) return;
    openEpics.value = new Set([id]);
    showGroupOf(id);
    q.delete("open");
    navigate(`/queue?${q}`, true, true);
  }, [search.value]);
  // Count against the address each tab would open, including a saved Sessions facet.
  // Reports includes tickets directly from Up next. Inbox uses only core status.
  const counts = statusSection("queueCounts").value;
  const count = (id) => {
    const address = id === view ? search.value : viewAddress("queue." + id, VIEWS[id], carryListFilters).split("?")[1];
    const { filters, query } = filtersIn(address);
    const filtered = narrowedBy(filters, query);
    if (!filtered && counts) return counts[id];
    const section = filtered ? needSection : statusSection;
    if (id === "epics") return matchEpics(epicLists(section("epics").value ?? []).open, filters, query).length;
    const rows = id === "next" ? queueTickets(section("upNext").value)
      : id === "sessions" ? section("sessionTickets").value?.rows
      : id === "reports" ? reportTickets(section("upNext").value) : workingReports();
    return rows?.filter(row => matchesRunFilters(row, filters, query)).length ?? "–";
  };
  const tabs = html`<${Segmented} fitCounts label="Queue view" value=${view} onChange=${v => visitView("queue." + view, "queue." + v, VIEWS[v], carryListFilters)}
    options=${[["next", "Up next"], ["epics", "Epics"], ["sessions", "Sessions"], ["reports", "Reports"], ["inbox", "Inbox"]].map(([id, name]) => [id, name, count(id)])} />`;
  if (view === "sessions") return html`<${SessionTickets} lead=${tabs} />`;
  if (view === "reports") return html`<${ReadyReports} lead=${tabs} />`;
  if (view === "inbox") return html`<${InboxReports} lead=${tabs} />`;
  return html`<${QueueList} key=${view} view=${view} tabs=${tabs} />`;
}

function QueueList({ view, tabs }) {
  const start = startOptions();
  const up = view === "next" ? needSection("upNext").value : statusSection("upNext").value;
  const epics = view === "epics" ? epicLists() : epicLists(statusSection("epics").value ?? []);
  const [filters, setFilters, query, setQuery] = useListFilters();
  const orders = view === "next" ? QUEUE_ORDERS : EPIC_ORDERS;
  const [order, setOrder] = useListOrder(orders, view === "next" ? "queue" : "project");
  const rows = [...queueTickets(up), ...queueHeld(up), ...[...epics.open, ...epics.finished].flatMap((epic) => epic.tickets)];
  // Both views have a count, so the title block keeps its shape and the toolbar stays put.
  const count = view === "next" ? queueTickets(up).filter((t) => matchesRunFilters(t, filters, query)).length : matchEpics(epics.open, filters, query).length;
  return html`<${QueuePage} class="runs queue" tabs=${tabs} count=${count} filter=${html`<${RunFilters} rows=${rows} filters=${filters} query=${query} onFilters=${setFilters} onQuery=${setQuery} epics=${view === "next"} order=${{ label: view === "next" ? "Ticket order" : "Epic order", value: order, onChange: setOrder, options: orders }} />`}>
    ${view === "next"
      ? html`<${Queued} /><${Operations} /><${UpNext} limit=${Infinity} filters=${filters} query=${query} start=${start} order=${order} />`
      : html`<${Epics} filters=${filters} query=${query} order=${order} />`}
  <//>`;
}
