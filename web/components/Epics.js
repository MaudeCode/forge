import { computed, signal, html, useState } from "../lib/h.js";
import { openEpicRows, hasRunFilters, orderBy, overrideText, isOpen, safeLink, ticketStatusLabel } from "../lib/format.js";
import { epicClick, epicPanel } from "../lib/router.js";
import { statusSection, needSection, pendingEpic, jobs, busy, actions, config } from "../lib/store.js";
import { Button, Select, Icon, Mark, Tag, Meta, ProjectIcon, Facts, Empty, Text, RelativeTime, Section } from "../ui/index.js";
import { matchesRunFilters } from "./ListFilters.js";
import { planProgress, CancelPlan, EditPlan, PanelBar, foldTo, Fold } from "./QueueShell.js";
import { TicketRow, PlanRows, Operations } from "./Rows.js";
import { startOptions, requestStart, planModel, planChoice, StartOptions, OverrideChips, ProviderModelFields } from "./StartControls.js";

// How far through its tickets an Epic is, for its progress ring.
const percentDone = (epic) => (epic?.tickets.length ? Math.round((100 * epic.tickets.filter((t) => t.done || epic.dismissed?.includes(t.id)).length) / epic.tickets.length) : 0);

// Every Epic the tab can list. A running Epic reads from its plan, which keeps finished members and notes;
// the rest come from status.epics with the scheduler's answer on whether they can start.
export const epicLists = (rows = needSection("epics").value ?? []) => {
  const plans = (statusSection("plans").value ?? []).filter((p) => p.epic).map((p) => ({ ...p, title: p.epic.title, restrictedCount: p.epic.restrictedCount }));
  const open = openEpicRows(plans, rows);
  // One row per Epic: its open row, else its newest finished run. A run cancelled and then run again is not listed.
  const listed = new Set(open.map(epicId)), latest = new Map();
  for (const p of plans) if (p.state !== "active" && !listed.has(p.epic.id) && !(latest.get(p.epic.id)?.createdAt > p.createdAt)) latest.set(p.epic.id, p);
  return { open, finished: [...latest.values()] };
};
// Epics opened on this page. They stay open through live updates, a change of tab and a start, until a reload.
export const openEpics = signal(new Set());
const toggleEpic = (id) => {
  const next = new Set(openEpics.value);
  if (!next.delete(id)) next.add(id);
  openEpics.value = next;
};
// An Epic title matches the whole Epic; otherwise search and filters narrow its rows. A narrowed Epic stays as the
// owner left it, open or closed, and its row counts the tickets that matched. Hidden tickets are no rows, so an Epic
// made only of them stays until something narrows the list.
export function matchEpics(list, filters, query) {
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
// The configured projects of an Epic's own tickets, the one with most of them first; a tie goes to config order.
function epicProjects(epic, projects) {
  const count = new Map();
  for (const t of epic.tickets) if (!t.outside && projects.includes(t.projectId)) count.set(t.projectId, (count.get(t.projectId) ?? 0) + 1);
  return [...count].sort(([a, x], [b, y]) => y - x || rank(projects, a) - rank(projects, b)).map(([id]) => id);
}
// "" when none of its tickets is in a configured project.
const mainProject = (epic, projects) => epicProjects(epic, projects)[0] ?? "";
const projectNames = (epic) => epicProjects(epic, config.value.projects.map((p) => p.trackerProjectId)).map((id) => config.value.projects.find((p) => p.trackerProjectId === id).name);
// Every project an Epic touches; the first, its main one, is drawn larger. `names` spells them out.
export const EpicProjects = ({ epic, names }) => {
  const list = projectNames(epic);
  return list.length > 0 && html`<span class=${`epic-projects${names ? " epic-projects-named" : ""}`}>${list.map((name) => names
    ? html`<span key=${name}><${ProjectIcon} name=${name} />${name}</span>` : html`<${ProjectIcon} key=${name} name=${name} label />`)}</span>`;
};
// The page's start options (provider, model and overrides) decide how an Epic starts.
// `panel` is the side panel's labelled button; a list row has the icon.
function EpicStart({ epic, panel, afterPlanId, stale }) {
  const start = startOptions(), { overrideLimits } = start;
  const hold = epic.startBlock?.message ?? (stale ? "Choose another start option." : pendingEpic(epic.id) ? "A request for this Epic is already pending." : null);
  const run = () => requestStart({ epic: epic.id, ...start, ...(afterPlanId && { afterPlanId }) });
  return panel
    ? html`<${Button} variant="primary" icon="play" label=${hold ?? (afterPlanId ? "Queue Epic" : `Run Epic: ${overrideText(overrideLimits).toLowerCase()} and start it`)} disabled=${!!hold} onClick=${run} />`
    : html`<${Button} size="sm" icon="play" class="next-run epic-run" data-menu-label="Run Epic" label=${hold ?? `Run Epic ${epic.title}`} disabled=${!!hold} onClick=${run} />`;
}
// What an Epic's row says about it: one state tag, then how far along it is and, while it runs, what its runs are doing.
function epicSummary(epic) {
  const running = epic.state === "active", states = jobs.value.filter((j) => isOpen(j) && epic.tickets.some((t) => t.id === j.taskId)).map((j) => j.state);
  const active = states.filter((s) => s !== "waiting").length, waiting = states.length - active;
  const [label, tone] = !epic.state ? (epic.startBlock ? ["Can't start", "attention"] : ["Ready", ""])
    : running && epic.epic.after ? [epic.epic.after.cancelled ? "Blocked" : "Queued", epic.epic.after.cancelled ? "attention" : ""]
    : running ? (waiting ? ["Needs you", "attention"] : ["Running", "on"])
    : epic.state === "done" ? ["Done", "ok"] : ["Cancelled", ""];
  const progress = [epic.tickets.length && planProgress(epic), running && active && `${active} running`, running && waiting && `${waiting} waiting for you`].filter(Boolean).join(" · ");
  return { label, tone, progress };
}
// A row in status.epics and the plan it becomes on start share the Epic's ID.
const epicId = (epic) => epic.epic?.id ?? epic.id;
const pins = computed(() => new Set(statusSection("pinnedEpics").value ?? []));
export function EpicPin({ epic }) {
  const id = epicId(epic), active = pins.value.has(id);
  // A pin follows an Epic through its runs. Finished rows allow removing a previous pin.
  if (!active && epic.state && epic.state !== "active") return null;
  const toggle = async () => {
    if (await actions.pinEpic(id, !active)) showGroupOf(id, epic, !active);
  };
  return html`<${Button} disabled=${busy.value} icon=${active ? "unpin" : "pin"} label=${active ? "Unpin Epic" : "Pin Epic"} onClick=${toggle} />`;
}
// What keeps an Epic from starting or finishing.
const epicNote = (epic) => {
  const after = epic.epic?.after;
  if (epic.state === "active" && after) return after.cancelled
    ? `${after.title} was cancelled. Cancel this Epic and queue it again to change the order.`
    : `Waiting for ${after.title} to finish.`;
  const hidden = epic.restrictedCount ?? 0;
  return epic.state ? epic.state === "active" && hidden > 0 && `${hidden} ticket${hidden === 1 ? "" : "s"} in projects Forge cannot read keep this Epic open.` : epic.startBlock?.message;
};
// `extra` adds actions beside a running Epic's Cancel, such as its place in the Queued list. `menu` keeps them all behind
// the row's More button; without it, what only a context menu offers stays off the row, and the Epic's panel has it.
export function EpicRow({ epic, show, narrowed, extra, menu = false }) {
  const id = epicId(epic);
  const running = epic.state === "active", started = !!epic.state;
  const note = epicNote(epic);
  const summary = epicSummary(epic), { label, tone } = summary, matched = narrowed && epic.tickets.filter(show).length;
  const progress = [summary.progress, narrowed && `${matched} matching`].filter(Boolean).join(" · ");
  // The symbol means one thing: the scheduler will refuse to start this Epic.
  const block = !started && epic.startBlock?.message, opens = epic.tickets.length > 0 || !!note, open = opens && openEpics.value.has(id);
  const title = html`${epic.title}
    ${pins.value.has(id) && html`<span class="epic-pin"><${Icon} name="pin" label="Pinned" /></span>`}
    ${block && html`<span class="epic-issue" title=${block}><${Icon} name="alert" label=${block} /></span>`}`;
  return html`<div class="epic">
    <${TicketRow} ticket=${{ id, name: `Epic ${epic.title}`, title }} plain meta=${{ project: undefined }}
      toggle=${{ expanded: opens ? open : undefined, disabled: !opens, onClick: () => toggleEpic(id), label: `${open ? "Hide" : "Show"} the tickets of ${epic.title}` }}
      link=${{ href: `?epic=${encodeURIComponent(id)}`, onClick: epicClick(id), "aria-current": epicPanel.value === id ? "true" : undefined }}
      mark=${html`<${Mark} tone=${tone} progress=${percentDone(epic)} label=${`${label}${progress ? `, ${progress}` : ""}`} />`}
      badge=${html`<${EpicProjects} epic=${epic} /><${Tag} tone=${tone}>${label}<//>`}
      actions=${!started && html`<${EpicStart} epic=${epic} />`}
      openLabel="Open Epic" context=${html`<${EpicPin} epic=${epic} />${running && !menu && html`<${EditPlan} plan=${epic} />`}`}
      menu=${menu}
      secondaryActions=${running && html`${extra}${menu && html`<${EditPlan} plan=${epic} />`}<${CancelPlan} plan=${epic} title=${`Cancel Epic ${epic.title}?`} label="Cancel Epic" icon="x" class="next-run" danger=${menu} />`}>
      ${progress && html`<span class="epic-progress">${progress}</span>`}
      ${running && html`<span class="epic-choice">${epic.epic.after ? `After ${epic.epic.after.title}` : `${planModel(epic)} · ${overrideText(epic.overrideLimits)}`}</span>`}
    <//>
    ${open && html`<div class="epic-tickets">${note && html`<p class="hint tone-attention epic-note">${note}</p>`}<${PlanRows} plan=${epic} show=${show} /></div>`}
  </div>`;
}
// One Epic in the side panel: its state, its start or the controls of its run, and its tickets, which open over it.
// A running Epic's providers, model and overrides are its plan's own and can be changed; one not started uses the page's start choices.
export const epicById = (id) => { const { open, finished } = epicLists(); return [...open, ...finished].find((epic) => epicId(epic) === id); };
export function EpicDetail({ epic, detail }) {
  const [afterPlanId, setAfterPlanId] = useState("");
  const choices = (statusSection("plans").value ?? []).filter(p => p.state === "active" && p.epic && p.epic.id !== epic?.id);
  const stale = afterPlanId && !choices.some(p => p.id === afterPlanId);
  const options = [["", "No wait"], ...choices.map(p => [p.id, p.epic.title])];
  if (stale) options.push([afterPlanId, "Plan no longer active"]);
  const running = epic?.state === "active", note = epic && epicNote(epic);
  const { label, tone, progress } = epic ? epicSummary(epic) : {}, runsOn = planChoice(running ? epic : null);
  const tracker = safeLink(detail?.url), done = percentDone(epic);
  return html`<${PanelBar} tone=${tone} progress=${epic ? done : undefined} label=${label} detail=${progress} options=${epic && !epic.state && html`<${StartOptions} />`} context=${running && html`<${EditPlan} plan=${epic} />`}>
      ${epic && html`<${EpicPin} epic=${epic} />`}
      ${tracker && html`<a class="btn btn-icon btn-ghost" href=${tracker} target="_blank" rel="noopener noreferrer" aria-label="Open in tracker" title="Open in tracker"><${Icon} name="issueOpened" /></a>`}
      ${epic && !epic.state && html`<${EpicStart} epic=${epic} panel afterPlanId=${afterPlanId} stale=${stale} />`}
      ${running && html`<${CancelPlan} plan=${epic} title=${`Cancel Epic ${epic.title}?`} label="Cancel Epic" danger />`}
    <//>
    <h3 class="ticket-title">${detail?.title ?? epic?.title ?? "Epic"}</h3>
    ${detail && html`<${Meta} all class="ticket-meta" priority=${detail.priority}><${Tag} title="Epic status">${ticketStatusLabel(detail.status)}<//><${Tag} wrap title=${`Assignee: ${detail.assignee ?? "Unassigned"}`}>${detail.assignee ?? "Unassigned"}<//>${detail.archived && html`<${Tag}>Archived<//>`}<//>`}
    ${epic && html`<${Facts} items=${[
      ["Forge", html`<p class="ticket-meta epic-state"><${Tag} tone=${tone}>${label}<//>${progress && html`<span class="muted">${progress}</span>`}</p>
        ${note && html`<p class="ticket-line tone-attention">${note}</p>`}`],
      ["Projects", projectNames(epic).length ? html`<${EpicProjects} epic=${epic} names />` : null],
      ["Start after", !epic.state && options.length > 1 ? html`<${Select} label="Start after" value=${afterPlanId} options=${options} onChange=${setAfterPlanId} />` : null],
      ["Runs on", running ? html`<${ProviderModelFields} ...${runsOn} disabled=${busy.value}
        onProvider=${(provider) => actions.planProvider(epic.id, { provider })} onModel=${(model) => actions.planProvider(epic.id, { ...runsOn, model })} />` : null],
      ["Overrides", running ? html`<${OverrideChips} value=${epic.overrideLimits} disabled=${busy.value} onChange=${(limits) => actions.planOverrides(epic.id, limits)} />
        <p class="hint">Changes apply to the tickets this Epic starts next.</p>` : null],
    ]} />`}
    <h4>Tickets</h4>
    ${epic?.tickets.length ? html`<div class="epic-tickets"><${PlanRows} plan=${epic} /></div>` : html`<${Empty}>No tickets Forge can read.<//>`}
    ${detail && html`<h4>Description</h4><${Text}>${detail.description}<//><h4>Acceptance</h4><${Text}>${detail.acceptanceCriteria}<//>`}
    ${detail && html`<h4>Discussion</h4>${detail.comments.length ? detail.comments.map((comment) => html`<article key=${comment.id}>
      <p class="ticket-line"><strong>${comment.author}</strong> · <${RelativeTime} at=${comment.createdAt} /></p><${Text}>${comment.body}<//>
    </article>`) : html`<${Empty}>No comments yet.<//>`}`}`;
}

// Pins affect only the filtered Epics list.
const stateOrder = ["Pinned", "Running", "Queued", "Ready", "Can't start"];
const stateOf = epic => epic.epic?.after ? "Queued" : epic.state ? "Running" : epic.startBlock ? "Can't start" : "Ready";
const groupOf = ({ epic }) => pins.value.has(epicId(epic)) ? "Pinned" : stateOf(epic);
// Within a state, put numbered titles first. Equal numbers and unnumbered titles keep queue order.
const epicNumber = ({ epic }) => Number(epic.title.match(/^\s*\d+/)?.[0] ?? Number.MAX_VALUE);
const byProjectState = (a, b) => stateOrder.indexOf(groupOf(a)) - stateOrder.indexOf(groupOf(b)) || epicNumber(a) - epicNumber(b);
// A link that names an Epic opens the group that holds it, by state and by project, so the Epic is on screen whichever
// order the page shows.
export const showGroupOf = (id, epic = epicById(id), pinned = pins.value.has(id)) => {
  if (!epic) return;
  foldTo(pinned ? "Pinned" : stateOf(epic), true);
  foldTo(mainProject(epic, config.value.projects.map((p) => p.trackerProjectId)), true);
};

export function Epics({ filters, query, order }) {
  const { open, finished } = epicLists();
  const shown = matchEpics(open, filters, query).toSorted(epicOrder(order));
  const section = (match) => html`<${EpicRow} key=${epicId(match.epic)} ...${match} />`;
  // Finished Epics stay out of the way until a search or filter could be looking for one.
  const done = matchEpics(finished, filters, query).toSorted(epicOrder(order));
  // By project: one group per project, in config order (Settings → Projects sets it), each Epic once under the project
  // with most of its tickets.
  const projects = config.value.projects.map((p) => p.trackerProjectId);
  const groups = order === "project"
    ? Object.entries(Object.groupBy(shown.toSorted(byProjectState), ({ epic }) => mainProject(epic, projects)))
      .sort(([a], [b]) => rank(projects, a) - rank(projects, b))
      .map(([id, list]) => [id, config.value.projects.find((p) => p.trackerProjectId === id)?.name ?? "No project", list])
      .map(([id, name, list]) => [id, html`<${ProjectIcon} name=${name} />${name}`, list])
    : Object.entries(Object.groupBy(shown, groupOf)).sort(([a], [b]) => stateOrder.indexOf(a) - stateOrder.indexOf(b)).map(([name, list]) => [name, name, list]);
  const group = ([key, name, list]) => html`<${Fold} key=${key} id=${key} class="epic-group" title=${name} count=${list.length}>${list.map(section)}<//>`;
  return html`<${Operations} />
    ${shown.length ? groups.map(group) : html`<${Empty}>${open.length ? "No Epics match." : "No open Epics."}<//>`}
    ${done.length > 0 && html`<${Section} collapsible class="epic-finished" title="Finished" count=${done.length} open=${!!query.trim() || hasRunFilters(filters)}>${done.map(section)}<//>`}`;
}
