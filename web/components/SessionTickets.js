// Tickets that T3 sessions reported creating: start one through the ordinary checks, or take it off the list.
import { html } from "../lib/h.js";
import { confirmAction } from "../lib/confirmation.js";
import { ago, threadLink, orderBy, overrideText, operationText } from "../lib/format.js";
import { runtimeShortName, runtimeName, serverNow, actions, busy, config, sessionTicketList, startingRun, issuesOpen, launchOperations, SESSION_ORIGIN, TRIAGE_ORIGIN } from "../lib/store.js";
import { Icon, Button, Section, Empty, RelativeTime } from "../ui/index.js";
import { useListFilters, useListOrder, TICKET_ORDERS, matchesRunFilters, useSelection, RunFilters, TicketSelection, SelectionBar, SelectionCheck } from "./ListFilters.js";
import { QueuePage } from "./QueueShell.js";
import { Operations, TicketRow, useRowPage } from "./Rows.js";
import { startOptions, openRun, startHold, runSelected, RunNow } from "./StartControls.js";

const sessionHint = () => `Tickets that ${runtimeShortName()} sessions reported creating, confirmed against the tracker. Forge discovery and upstream release-review sessions are excluded. A ticket here still needs its readiness checks to start, and nothing starts on its own.`;

// A ticket's Open session link, for its latest report. Its tooltip says how long ago that was, so it reads the clock for itself.
function SessionLink({ ticket: t, latest }) {
  const label = `Open in ${runtimeName()}: ${latest.title || "session"}, reported ${ago(latest.at, serverNow())}${t.sources.length > 1 ? `; ${t.sources.length - 1} more ${t.sources.length === 2 ? "session" : "sessions"} reported it` : ""}`;
  return html`<a class="btn btn-sm btn-icon next-run" href=${threadLink(latest)} aria-label=${`Open the session that reported ${t.key} in ${runtimeName()}`} title=${label}><${Icon} name="commentDiscussion" /><span class="next-action-label">Open session</span></a>`;
}

const dismiss = (tickets, onDismiss) => {
  const ids = tickets.map(t => t.taskId), keys = tickets.map(t => t.key).join(", ");
  confirmAction({ title: `Remove ${tickets.length === 1 ? keys : `${tickets.length} tickets`} from the session list?`, message: `${keys}. Kanvil tickets, their runs and automatic scheduling are unchanged. Removed entries do not come back when a session reports them again.`, label: "Remove" }, async () => {
    if (await actions.dismissSessionTicket(ids)) onDismiss?.();
  });
};
// What a listed ticket offers besides Run, on its row and in its panel: the session of its latest report, and leaving the list.
export const SessionActions = ({ ticket: t, onDismiss }) => html`<${SessionLink} ticket=${t} latest=${t.sources.reduce((a, b) => (b.at > a.at ? b : a))} />
  <${Button} size="sm" icon class="next-run" aria-label=${`Remove ${t.key} from Session tickets`} title="Remove from this list. The ticket is unchanged." disabled=${busy.value} onClick=${() => dismiss([t], onDismiss)}><${Icon} name="dash" /><span class="next-action-label">Remove</span><//>`;
export const sessionNames = (t) => [...new Set(t.sources.map((src) => src.title || `a ${runtimeShortName()} session`))].join(", ");

// The Queue page's Sessions view; `lead` is the Queue's view switch.
export function SessionTickets({ lead } = {}) {
  const [filters, setFilters, query, setQuery] = useListFilters();
  const [order, setOrder] = useListOrder(TICKET_ORDERS, "newest"), sorted = orderBy(order);
  const start = startOptions(), { overrideLimits } = start;
  const c = config.value,
    s = sessionTicketList();
  // A ticket being started moves to the top and shows its progress in place; failures go to the notification area.
  const starting = (t) => !!startingRun(t.key) || openRun({ ...t, id: t.taskId });
  const rows = (s?.rows ?? []).filter((t) => matchesRunFilters(t, filters, query)).toSorted((a, b) => starting(b) - starting(a) || sorted(a, b));
  const { visible, more } = useRowPage("queue.sessions", rows);
  const selection = useSelection(visible.map(t => t.taskId));
  const picked = visible.filter(t => selection.picked.includes(t.taskId));
  const held = picked.map(t => startHold({ ...t, id: t.taskId }) ?? t.unavailable).find(Boolean);
  const project = (id) => c.projects.find((p) => p.trackerProjectId === id);
  return html`<${QueuePage} class="queue" tabs=${lead} count=${s ? rows.length : null} hint=${sessionHint()} filter=${html`<${RunFilters} rows=${s?.rows ?? []} filters=${filters} query=${query} onFilters=${setFilters} onQuery=${setQuery} sessions epics order=${{ label: "Creation order", value: order, onChange: setOrder, options: TICKET_ORDERS }} />`} tools=${html`<${TicketSelection} selection=${selection} />`}>
    ${s?.error && html`<p class="hint tone-attention stale-list"><${Icon} name="alert" />${s.error.message} <${Button} variant="ghost" size="sm" icon="alert" label="See issues" onClick=${() => (issuesOpen.value = true)} /></p>`}
    <${Operations} list=${launchOperations.value.filter((op) => op.origin !== SESSION_ORIGIN && op.origin !== TRIAGE_ORIGIN)} />
    <${Section} class="list">
      ${selection.selecting && !!rows.length && html`<${SelectionBar} selection=${selection} what="tickets" disabled=${busy.value}>
        <${Button} size="sm" icon="play" label="Run selected tickets" disabled=${!picked.length || !!held} title=${held ?? `${overrideText(overrideLimits)} and start selected tickets.`} onClick=${() => runSelected(picked, SESSION_ORIGIN, start, selection.clear)} />
        <${Button} size="sm" icon="dash" label="Remove selected tickets" disabled=${!picked.length || busy.value} onClick=${() => dismiss(picked)} />
      <//>`}
      ${!s
        ? html`<${Empty}>Sessions have not been read yet.<//>`
        : rows.length
          ? visible.map((t) => {
              // One session action per row, for the latest report; the facet line names every session.
              const ticket = { ...t, id: t.taskId }, hold = startHold(ticket) ?? t.unavailable, op = startingRun(t.key);
              return html`<${TicketRow} key=${t.taskId} ticket=${ticket} project=${project(t.projectId)}
                selection=${html`<${SelectionCheck} selection=${selection} id=${t.taskId} name=${t.key} disabled=${busy.value} />`}
                actions=${html`<${RunNow} ticket=${ticket} hold=${hold} origin=${SESSION_ORIGIN} ...${start} />`}
                secondaryActions=${html`<${SessionActions} ticket=${t} />`}>
                ${op && html`<span class="row-progress" role="status"><i class="spinner"></i>${operationText(op)}</span>`}
                <span class="session-sources" title=${`The ${runtimeShortName()} session that reported creating this ticket`}>${sessionNames(t)}</span>
                <${RelativeTime} class="muted" at=${t.createdAt} form="age" title=${new Date(t.createdAt).toLocaleString()} />
                ${t.refreshError && html`<span class="tone-attention" title=${`Last read failed: ${t.refreshError}`}>tracker read failed</span>`}
                ${t.unavailable && html`<b class="tone-attention" title=${t.unavailable}><${Icon} name="circleSlash" label=${t.unavailable} /></b>`}
              <//>`;
            })
          : html`<${Empty}>${s.rows.length ? "No session tickets match." : "No session has reported creating a ticket that is still open."}<//>`}
      ${more}
      ${s?.at && html`<p class="hint">Sessions read <${RelativeTime} at=${s.at} />.</p>`}
    <//>
  <//>`;
}
