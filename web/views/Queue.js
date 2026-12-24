// Everything that can start: what the owner queued, the scheduler's Up next list, Epics, and the tickets that came
// from T3 sessions and inbox reports. The automatic queue and the owner's own stay visibly apart.
import { html, signal, useEffect, useLayoutEffect, useState } from "../lib/h.js";
import { config, statusSection, needSection, sessionTicketCount, jobs, actions, busy, pendingEpic, pendingRun } from "../lib/store.js";
import { isOpen, matchesRunFilters, hasRunFilters, overrideText, ticketStatusLabel, safeLink, orderBy, queueTickets, queueHeld, PROVIDERS } from "../lib/format.js";
import { Button, Dialog, Segmented, Tag, Mark, Icon, Empty, Facts, Section, RowBody, Meta, Text, SortableList, RelativeTime } from "../ui/index.js";
import { QueuePage, swipeActions, requestStart, UpNext, Operations, StartOptions, OverrideChips, startOptions, forceStart, PlanRows, planProgress, CancelPlan, TicketRow, RowActions, PanelBar, ProviderModelFields, planChoice, startModel, planModel, planProviderIcon, planProviderBadge } from "./Deck.js";
// How far through its tickets an Epic is, for its progress ring.
const percentDone = (epic) => (epic?.tickets.length ? Math.round((100 * epic.tickets.filter((t) => t.done || epic.dismissed?.includes(t.id)).length) / epic.tickets.length) : 0);
import { useListFilters, useListOrder, carryListFilters, QUEUE_ORDERS, EPIC_ORDERS, RunFilters } from "./Runs.js";
import { SessionTickets } from "./SessionTickets.js";
import { ReadyReports, readyReportCount, InboxReports, inboxReportCount } from "./Triage.js";
import { search, navigate, visitView, epicClick, epicPanel } from "../lib/router.js";

// Every Epic the tab can list. A running Epic reads from its plan, which keeps finished members and notes;
// the rest come from status.epics with the scheduler's answer on whether they can start.
const epicLists = () => {
  const plans = (statusSection("plans").value ?? []).filter((p) => p.epic).map((p) => ({ ...p, title: p.epic.title, restrictedCount: p.epic.restrictedCount }));
  const running = plans.filter((p) => p.state === "active");
  const open = [...running, ...(needSection("epics").value ?? []).filter((row) => !running.some((p) => p.epic.id === row.id))];
  // One row per Epic: its open row, else its newest finished run. A run cancelled and then run again is not listed.
  const listed = new Set(open.map((e) => e.epic?.id ?? e.id)), latest = new Map();
  for (const p of plans) if (p.state !== "active" && !listed.has(p.epic.id) && !(latest.get(p.epic.id)?.createdAt > p.createdAt)) latest.set(p.epic.id, p);
  return { open, finished: [...latest.values()] };
};
// Epics opened on this page. They stay open through live updates, a change of tab and a start, until a reload.
const openEpics = signal(new Set());
const toggleEpic = (id) => {
  const next = new Set(openEpics.value);
  if (!next.delete(id)) next.add(id);
  openEpics.value = next;
};
// An Epic title matches the whole Epic; otherwise search and filters narrow its rows. A narrowed Epic stays as the
// owner left it, open or closed, and its row counts the tickets that matched. Hidden tickets are no rows, so an Epic
// made only of them stays until something narrows the list.
function matchEpics(list, filters, query) {
  const text = query.trim().toLowerCase();
  return list.flatMap((epic) => {
    const titled = text && epic.title.toLowerCase().includes(text);
    const show = (t) => matchesRunFilters(t, filters, titled ? "" : query);
    const narrowed = hasRunFilters(filters) || (!!text && !titled);
    return epic.tickets.some(show) || !narrowed ? [{ epic, show, narrowed }] : [];
  });
}
// What an Epic sorts by: its most urgent and its newest ticket still open, or of all its tickets once none is.
const epicOrder = (order) => orderBy(order, ({ epic }) => {
  const open = epic.tickets.filter((t) => !t.done), list = open.length ? open : epic.tickets;
  return { priority: list.toSorted(orderBy("priority"))[0]?.priority, createdAt: list.map((t) => t.createdAt).sort().at(-1) };
});
// Where a project sits in config order; "" (no configured project) comes last.
const rank = (projects, id) => (id ? projects.indexOf(id) : projects.length);
// The configured project with most of an Epic's own tickets; a tie goes to the one first in config order.
// "" when none of its tickets is in a configured project.
function mainProject(epic, projects) {
  const count = new Map();
  for (const t of epic.tickets) if (!t.outside && projects.includes(t.projectId)) count.set(t.projectId, (count.get(t.projectId) ?? 0) + 1);
  return [...count].sort(([a, x], [b, y]) => y - x || rank(projects, a) - rank(projects, b))[0]?.[0] ?? "";
}
// The page's start options (provider, model and overrides) decide how an Epic starts.
// `panel` is the side panel's labelled button; a list row has the icon.
function EpicStart({ epic, panel }) {
  const start = startOptions(), { overrideLimits } = start;
  const hold = epic.startBlock?.message ?? (pendingEpic(epic.id) ? "A request for this Epic is already pending." : null);
  const run = () => requestStart({ epic: epic.id, ...start });
  return panel
    ? html`<${Button} variant="primary" icon="play" label=${hold ?? `Run Epic: ${overrideText(overrideLimits).toLowerCase()} and start it`} disabled=${!!hold} onClick=${run} />`
    : html`<${Button} size="sm" icon="play" class="next-run epic-run" label=${hold ?? `Run Epic ${epic.title}`} disabled=${!!hold} onClick=${run} />`;
}
// What an Epic's row says about it: one state tag, then how far along it is and, while it runs, what its runs are doing.
function epicSummary(epic) {
  const running = epic.state === "active", states = jobs.value.filter((j) => isOpen(j) && epic.tickets.some((t) => t.id === j.taskId)).map((j) => j.state);
  const active = states.filter((s) => s !== "waiting").length, waiting = states.length - active;
  const [label, tone] = !epic.state ? (epic.startBlock ? ["Can't start", "attention"] : ["Ready", ""])
    : running ? (waiting ? ["Needs you", "attention"] : ["Running", "on"])
    : epic.state === "done" ? ["Done", "ok"] : ["Cancelled", ""];
  const progress = [epic.tickets.length && planProgress(epic), running && active && `${active} running`, running && waiting && `${waiting} waiting for you`].filter(Boolean).join(" · ");
  return { label, tone, progress };
}
// A row in status.epics and the plan it becomes on start share the Epic's ID.
const epicId = (epic) => epic.epic?.id ?? epic.id;
// What keeps an Epic from starting or finishing.
const epicNote = (epic) => {
  const hidden = epic.restrictedCount ?? 0;
  return epic.state ? epic.state === "active" && hidden > 0 && `${hidden} ticket${hidden === 1 ? "" : "s"} in projects Forge cannot read keep this Epic open.` : epic.startBlock?.message;
};
// `extra` adds actions beside a running Epic's Cancel, such as its place in the Queued list.
function EpicRow({ epic, show, narrowed, extra, menu = false }) {
  const id = epicId(epic);
  const running = epic.state === "active", started = !!epic.state;
  const note = epicNote(epic);
  const summary = epicSummary(epic), { label, tone } = summary, matched = narrowed && epic.tickets.filter(show).length;
  const progress = [summary.progress, narrowed && `${matched} matching`].filter(Boolean).join(" · ");
  // The symbol means one thing: the scheduler will refuse to start this Epic.
  const block = !started && epic.startBlock?.message, opens = epic.tickets.length > 0 || !!note, open = opens && openEpics.value.has(id);
  return html`<div class="epic">
    <${TicketRow} ticket=${{ id, name: `Epic ${epic.title}`, title: html`${epic.title}${block && html`<span class="epic-issue" title=${block}><${Icon} name="alert" label=${block} /></span>`}` }} plain meta=${{ project: undefined }}
      toggle=${{ expanded: opens ? open : undefined, disabled: !opens, onClick: () => toggleEpic(id), label: `${open ? "Hide" : "Show"} the tickets of ${epic.title}` }}
      link=${{ href: `?epic=${encodeURIComponent(id)}`, onClick: epicClick(id), "aria-current": epicPanel.value === id ? "true" : undefined }}
      mark=${html`<${Mark} tone=${tone} progress=${percentDone(epic)} label=${`${label}${progress ? `, ${progress}` : ""}`} />`}
      badge=${html`<${Tag} tone=${tone}>${label}<//>`}
      actions=${!started && html`<${EpicStart} epic=${epic} />`}
      menu=${menu}
      secondaryActions=${running && html`${extra}<${CancelPlan} plan=${epic} title=${`Cancel Epic ${epic.title}?`} label="Cancel Epic" icon="x" class="next-run" danger=${menu} />`}>
      ${progress && html`<span class="epic-progress">${progress}</span>`}
      ${running && html`<span class="epic-choice">${planModel(epic)} · ${overrideText(epic.overrideLimits)}</span>`}
    <//>
    ${open && html`<div class="epic-tickets">${note && html`<p class="hint tone-attention epic-note">${note}</p>`}<${PlanRows} plan=${epic} show=${show} /></div>`}
  </div>`;
}
// One Epic in the side panel: its state, its start or the controls of its run, and its tickets, which open over it.
// A running Epic's overrides are its plan's own and can be changed; one not started uses the page's start choices.
export const epicById = (id) => { const { open, finished } = epicLists(); return [...open, ...finished].find((epic) => epicId(epic) === id); };
export function EpicDetail({ epic, detail }) {
  const running = epic?.state === "active", note = epic && epicNote(epic);
  const { label, tone, progress } = epic ? epicSummary(epic) : {};
  const tracker = safeLink(detail?.url), done = percentDone(epic);
  return html`<${PanelBar} tone=${tone} progress=${epic ? done : undefined} label=${label} detail=${progress}>
      ${tracker && html`<a class="btn btn-icon btn-ghost" href=${tracker} target="_blank" rel="noopener noreferrer" aria-label="Open in tracker" title="Open in tracker"><${Icon} name="issueOpened" /></a>`}
      ${epic && !epic.state && html`<${StartOptions} /><${EpicStart} epic=${epic} panel />`}
      ${running && html`<${CancelPlan} plan=${epic} title=${`Cancel Epic ${epic.title}?`} label="Cancel Epic" danger />`}
    <//>
    <h3 class="ticket-title">${detail?.title ?? epic.title}</h3>
    ${detail && html`<${Meta} all class="ticket-meta" priority=${detail.priority}><${Tag} title="Epic status">${ticketStatusLabel(detail.status)}<//><${Tag} wrap title=${`Assignee: ${detail.assignee ?? "Unassigned"}`}>${detail.assignee ?? "Unassigned"}<//>${detail.archived && html`<${Tag}>Archived<//>`}<//>`}
    ${epic && html`<${Facts} items=${[
      ["Forge", html`<p class="ticket-meta epic-state"><${Tag} tone=${tone}>${label}<//>${progress && html`<span class="muted">${progress}</span>`}</p>
        ${note && html`<p class="ticket-line tone-attention">${note}</p>`}`],
      ["Runs on", running ? planModel(epic) : null],
      ["Overrides", running ? html`<${OverrideChips} value=${epic.overrideLimits} disabled=${busy.value} onChange=${(limits) => actions.planOverrides(epic.id, limits)} />
        <p class="hint">A change applies to the tickets this Epic starts next.</p>` : null],
    ]} />`}
    <h4>Tickets</h4>
    ${epic?.tickets.length ? html`<div class="epic-tickets"><${PlanRows} plan=${epic} /></div>` : html`<${Empty}>No tickets Forge can read.<//>`}
    ${detail && html`<h4>Description</h4><${Text}>${detail.description}<//><h4>Acceptance</h4><${Text}>${detail.acceptanceCriteria}<//>`}
    ${detail && html`<h4>Discussion</h4>${detail.comments.length ? detail.comments.map((comment) => html`<article key=${comment.id}>
      <p class="ticket-line"><strong>${comment.author}</strong> · <${RelativeTime} at=${comment.createdAt} /></p><${Text}>${comment.body}<//>
    </article>`) : html`<${Empty}>No comments yet.<//>`}`}`;
}

// The Epic groups the owner closed in this browser, by project ID or state name.
const GROUPS = "factoryEpicGroups";
const closedGroups = signal((() => {
  try { const v = JSON.parse(globalThis.localStorage?.getItem(GROUPS) ?? "null"); return Array.isArray(v) ? v : []; } catch { return []; }
})());
// A details element also reports the open state it is drawn with, so only a change is kept.
const toggleGroup = (key, open) => {
  if (closedGroups.value.includes(key) !== open) return;
  closedGroups.value = open ? closedGroups.value.filter((k) => k !== key) : [...closedGroups.value, key];
  try { globalThis.localStorage?.setItem(GROUPS, JSON.stringify(closedGroups.value)); } catch { /* private window: the choice lasts until reload */ }
};
// An open Epic's group by state; the Running, Ready and Can't start groups are in this order.
const stateOf = ({ epic }) => epic.state ? "Running" : epic.startBlock ? "Can't start" : "Ready", stateOrder = ["Running", "Ready", "Can't start"];
// A link that names an Epic opens the group that holds it, by state and by project, so the Epic is on screen whichever
// order the page shows.
const showGroupOf = (id) => {
  const epic = epicById(id);
  if (!epic) return;
  toggleGroup(stateOf({ epic }), true);
  toggleGroup(mainProject(epic, config.value.projects.map((p) => p.trackerProjectId)), true);
};

function Epics({ filters, query, order }) {
  const { open, finished } = epicLists();
  const shown = matchEpics(open, filters, query).toSorted(epicOrder(order));
  const section = (match) => html`<${EpicRow} key=${match.epic.id} ...${match} />`;
  const done = matchEpics(finished, filters, query).toSorted(epicOrder(order));
  // Finished Epics stay out of the way until a search or filter could be looking for one.
  // Open Epics in three groups, in the order they ask for attention: running, ready to start, and those that cannot start;
  // or, by project, one group per configured project with those three in that order inside it.
  const byState = (a, b) => stateOrder.indexOf(stateOf(a)) - stateOrder.indexOf(stateOf(b));
  // By project: one group per project, in config order (Settings → Projects sets it), each Epic once under the project
  // with most of its tickets.
  const projects = config.value.projects.map((p) => p.trackerProjectId);
  const groups = order === "project"
    ? Object.entries(Object.groupBy(shown.toSorted(byState), ({ epic }) => mainProject(epic, projects)))
      .sort(([a], [b]) => rank(projects, a) - rank(projects, b))
      .map(([id, list]) => [id, config.value.projects.find((p) => p.trackerProjectId === id)?.name ?? "No project", list])
    : Object.entries(Object.groupBy(shown, stateOf)).sort(([a], [b]) => stateOrder.indexOf(a) - stateOrder.indexOf(b)).map(([name, list]) => [name, name, list]);
  // A group closes and opens anywhere on its title bar.
  const group = ([key, name, list]) => html`<${Section} key=${key} collapsible class="epic-group" title=${name} count=${list.length}
    open=${!closedGroups.value.includes(key)} onToggle=${(e) => toggleGroup(key, e.currentTarget.open)}>${list.map(section)}<//>`;
  return html`<${Operations} />
    ${shown.length ? groups.map(group) : html`<${Empty}>${open.length ? "No Epics match." : "No open Epics."}<//>`}
    ${done.length > 0 && html`<${Section} collapsible class="epic-finished" title="Finished" count=${done.length} open=${!!query.trim() || hasRunFilters(filters)}>${done.map(section)}<//>`}`;
}

// What the owner started that waits for or holds slots: queued runs, chains and running Epics, in the order the
// scheduler offers them free slots. Dragging a row's handle, or the arrow keys on it, changes that order.
const planName = (p) => p.epic ? `Epic ${p.epic.title}` : p.queued ? p.target.key : `chain to ${p.target.key}`;
function PlanProviderDialog({ plan, onClose }) {
  const initial = planChoice(plan);
  const [provider, setProvider] = useState(initial.provider);
  const [model, setModel] = useState(initial.model);
  useEffect(() => {
    if (!plan) return;
    setProvider(initial.provider);
    setModel(initial.model);
  }, [plan?.id, plan?.provider, plan?.model]);
  useEffect(() => {
    if (plan && !provider && initial.provider) setProvider(initial.provider);
  }, [plan?.id, initial.provider]);
  const nextModel = startModel(provider, model);
  const nextProvider = nextModel === "auto" && provider && provider !== "auto" ? provider : undefined;
  const valid = provider === "auto" || PROVIDERS.some((p) => p.driver === provider);
  const changed = !!plan && valid && (nextModel !== plan.model || nextProvider !== plan.provider);
  const save = async () => {
    if (!plan || !changed) return;
    if (await actions.planProvider(plan.id, { provider: nextProvider, model: nextModel })) onClose();
  };
  return html`<${Dialog} open=${!!plan} onClose=${onClose} title=${plan ? `Change provider for ${planName(plan)}` : "Change provider"}
    actions=${html`<${Button} variant="ghost" onClick=${onClose}>Cancel<//>
      <${Button} variant="primary" disabled=${busy.value || !changed} onClick=${save}>Save<//>`}>
    ${plan && html`
      <${ProviderModelFields} provider=${provider} model=${model} disabled=${busy.value}
        onProvider=${(next) => { setProvider(next); if (next !== provider) setModel("auto"); }}
        onModel=${setModel} />
      ${!plan.queued && html`<p class="hint">Applies to tickets started next.</p>`}
    `}
  <//>`;
}
function Queued() {
  const plans = (statusSection("plans").value ?? []).filter((p) => p.state === "active");
  const [providerPlanId, setProviderPlanId] = useState(null);
  if (!plans.length) return null;
  const editingPlan = providerPlanId ? plans.find((p) => p.id === providerPlanId) ?? null : null;
  const epics = epicLists().open;
  const move = (from, to) => { const ids = plans.map((p) => p.id); ids.splice(to, 0, ...ids.splice(from, 1)); actions.orderPlans(ids); };
  // A queued run waits on a limit or on its model's allowance. Starting it now asks again with every limit overridden and
  // the page's provider and model choice; the scheduler replaces the queued run with that request.
  const startNow = (p) => forceStart(p.target.key);
  // Any item but the first can jump the line; a drag or the arrow keys on its handle place it exactly.
  const top = (p, i) => i > 0 && html`<${Button} variant="ghost" size="sm" icon="arrowUp" class="btn-icon next-run" label=${`Move ${planName(p)} to the top`} onClick=${() => move(i, 0)}><span class="next-action-label">Move to the top</span><//>`;
  const changeProvider = (p) => html`<${Button} variant="ghost" size="sm" icon=${planProviderIcon(p)} class="btn-icon next-run" label=${`Change provider for ${planName(p)}`} disabled=${busy.value} onClick=${() => setProviderPlanId(p.id)}><span class="next-action-label">Change provider</span><//>`;
  const item = (p, i) => p.epic ? html`<${EpicRow} epic=${epics.find((e) => e.id === p.id)} show=${() => true} menu extra=${html`${top(p, i)}${changeProvider(p)}`} />`
    : p.queued ? html`<div class="queued-run"><${PlanRows} plan=${p} /><div class="next-actions"><${Button} size="sm" icon="play" class="next-run" label=${`Start ${p.target.key} now: every limit overridden`} disabled=${busy.value || pendingRun(p.target.key)} onClick=${() => startNow(p)} />
        <${RowActions} menu label=${`More actions for ${p.target.key}`}>${top(p, i)}${changeProvider(p)}<${CancelPlan} plan=${p} title=${`Cancel the queued run for ${p.target.key}?`} label="Cancel queued run" icon="x" class="next-run" danger /><//></div></div>`
    : html`<div class="queued-run"><div class="chain-row"><${Mark} label="Chain" /><${RowBody} title=${html`Chain to <b class="key">${p.target.key}</b>`}><${Meta} model=${planProviderBadge(p)}><span>${planProgress(p)}</span><//><//></div>
        <div class="next-actions"><${RowActions} menu label=${`More actions for the chain to ${p.target.key}`}>${top(p, i)}${changeProvider(p)}<${CancelPlan} plan=${p} title=${`Cancel the chain to ${p.target.key}?`} label="Cancel chain" icon="x" class="next-run" danger /><//></div></div>
      <div class="epic-tickets"><${PlanRows} plan=${p} /></div>`;
  return html`<${Section} class="queued" title="Your queue" count=${plans.length} hint=${plans.length > 1 && "The top row gets the next free slot. Drag a handle to reorder, or focus it and press the arrow keys."}>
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
  const start = startOptions(), epics = epicLists(), up = needSection("upNext").value;
  // The open view counts what its filters leave, as its rows do; the others count everything they hold.
  const totals = { next: queueTickets(up).length, epics: epics.open.length, sessions: sessionTicketCount(), reports: readyReportCount(), inbox: inboxReportCount() };
  const tabs = (count) => html`<${Segmented} fitCounts label="Queue view" value=${view} onChange=${v => visitView("queue." + view, "queue." + v, VIEWS[v], carryListFilters)}
    options=${[["next", "Up next"], ["epics", "Epics"], ["sessions", "Sessions"], ["reports", "Reports"], ["inbox", "Inbox"]].map(([id, name]) => [id, name, (id === view ? count : null) ?? totals[id]])} />`;
  if (view === "sessions") return html`<${SessionTickets} lead=${tabs} />`;
  if (view === "reports") return html`<${ReadyReports} lead=${tabs} />`;
  if (view === "inbox") return html`<${InboxReports} lead=${tabs} />`;
  return html`<${QueueList} key=${view} view=${view} tabs=${tabs} up=${up} epics=${epics} start=${start} />`;
}

function QueueList({ view, tabs, up, epics, start }) {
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
