import { html } from "../lib/h.js";
import { confirmAction } from "../lib/confirmation.js";
import { reportDecisions, outcomeText, ticketKey, trackerLink, providerName, operationText, streamReason, queueTickets, reportRows, workingInbox, orderBy, overrideText } from "../lib/format.js";
import { ticketClick } from "../lib/router.js";
import { actions, busy, config, TRIAGE_ORIGIN as ORIGIN, needSection, statusSection, startingRun } from "../lib/store.js";
import { Button, Icon, Tag, RelativeTime, Section, Empty } from "../ui/index.js";
import { useListFilters, useListOrder, TICKET_ORDERS, matchesRunFilters, RunFilters, useSelection, TicketSelection, SelectionBar } from "./ListFilters.js";
import { QueuePage } from "./QueueShell.js";
import { TicketRow, useRowPage, PagedRows } from "./Rows.js";
import { startHold, RunNow, openRun, startOptions, runSelected } from "./StartControls.js";

const verdictTone = { actionable: "on", "needs-info": "attention", duplicate: "ok", "already-exists": "ok", spam: "label" };
// Tags for the outcomes other than a triage verdict.
const outcomeTag = {
  "triage-failed": ["attention", "failed"], promoted: ["on", "promoted"], "promotion-queued": ["", "queued"],
  "promotion-blocked": ["label", "blocked"], "needs-owner": ["attention", "needs owner"], "promotion-failed": ["attention", "promotion failed"],
  closed: ["label", "closed"], waiting: ["", "waiting"], triaging: ["on", "triaging"], "awaiting-promotion": ["", "to promote"], held: ["attention", "on hold"], matched: ["ok", "matched"],
  confirmed: ["ok", "confirmed"], unconfirmed: ["attention", "not confirmed"],
};
export { outcomeText };
export function decisions(d) {
  return reportDecisions(d).map(choice => {
    const send = reason => actions.triageReport(d.ticketId, d.ticket, choice.id, choice.confirmation, choice.reason ?? reason);
    return { ...choice, run: () => choice.dialog ? confirmAction(choice.dialog, send) : send() };
  });
}
// The decisions as a row's action props: the first stays on the row, the rest fold into its menu on a phone.
export function decide(row) {
  const [first, ...rest] = decisions(row.event.data).map((a) => html`<${Button} key=${a.id} size="sm" icon class="next-run" aria-label=${a.name} title=${a.label} disabled=${busy.value} onClick=${a.run}><${Icon} name=${a.icon} /><span class="next-action-label">${a.label}</span><//>`);
  return rest.length ? { actions: first, secondaryActions: rest } : { actions: first };
}
// The ticket a duplicate verdict names, the report this one waits for, or a report matched to a ticket, opened in the ticket panel.
export const DuplicateLink = ({ of: key, label = `Open ${key}` }) => key && html`<a href=${`?ticket=${encodeURIComponent(key)}`} onClick=${ticketClick(ticketKey(key))} title=${`Open ${key}`}>${label}</a>`;

// A report as a row's data. It keeps the project its journal entry recorded; older entries use the inbox's current project.
export const reportRow = (event, id, c = config.value) => ({ id, event, key: event.data.ticket, title: outcomeText(event), projectId: event.data.projectId ?? c.projects.find((p) => p.inbox?.trackerProjectId === event.data.inboxId)?.trackerProjectId, createdAt: event.time });

// A report ticket that can be started, or the inbox report with its outcome.
export function Result({ row, selection, start, progress, decision, held }) {
  const c = config.value, d = row.event?.data;
  const [tone, label] = !d ? ["", "user report"] : d.checking ? ["", "checking"] : d.outcome === "triaged" ? [verdictTone[d.verdict] ?? "", d.verdict] : outcomeTag[d.outcome] ?? ["attention", "error"];
  const tag = html`<${Tag} tone=${tone}>${label}<//>`;
  const report = d?.ticketId && d.inboxId && trackerLink(c, "projects", d.inboxId, "tickets", d.ticketId), when = html`<${RelativeTime} class="muted" at=${row.createdAt} form="age" title=${new Date(row.createdAt).toLocaleString()} />`;
  const provider = d?.provider && html`<span>${providerName(d.provider)}</span>`;
  if (row.reportTicket) {
    const hold = startHold(row) ?? row.unavailable;
    // Labels stay searchable and filterable but are not listed; the tag, priority and difficulty say enough.
    return html`<${TicketRow} ticket=${{ ...row, labels: [] }} project=${row.project} badge=${tag} selection=${selection}
      actions=${html`<${RunNow} ticket=${row} hold=${hold} origin=${ORIGIN} ...${start} />`}
      secondaryActions=${report && html`<a class="btn btn-sm btn-icon next-run" href=${report} target="_blank" rel="noopener noreferrer" onClick=${ticketClick(ticketKey(d.ticket))} aria-label=${`Open the report ${d.ticket}`} title=${`Open the report ${d.ticket}`}><${Icon} name="arrowRight" /><span class="next-action-label">Open report</span></a>`}>
      ${progress && html`<span class="row-progress" role="status"><i class="spinner"></i>${operationText(progress)}</span>`}
      ${d?.ticket && html`<span>from ${d.ticket}</span>`}${provider}${when}
    <//>`;
  }
  // A promoted result the scheduler could not read back links its tag to the promoted ticket.
  const promoted = d.promoted && row.projectId && trackerLink(c, "projects", row.projectId, "tickets", d.promotedId ?? d.promoted);
  const badge = promoted ? html`<${Tag} tone=${tone} href=${promoted} onClick=${ticketClick(ticketKey(d.promoted))} title=${`Open ${d.promoted}`}>${label}<//>` : tag;
  return html`<${TicketRow} ticket=${{ id: d.ticketId, projectId: d.inboxId, key: d.ticket, title: row.title }} project=${{ name: d.project }} badge=${badge} selection=${selection} ...${decision} plain><${DuplicateLink} of=${["triaged", "matched", "confirmed", "unconfirmed"].includes(d.outcome) ? d.duplicateOf : d.waitsOn} />${held && html`<b class="tone-attention">${streamReason(held)}</b>`}${provider}${when}<//>`;
}

export function reportTickets(up = statusSection("upNext").value) {
  const tickets = queueTickets(up), c = config.value;
  return reportRows(tickets, statusSection("triageResults").value ?? [], openRun)
    .map((t) => ({ ...t, reportTicket: true, project: c.projects.find((p) => p.trackerProjectId === t.projectId) }));
}
export const narrowedBy = (filters, query) => query.trim() || Object.values(filters).some((value) => Array.isArray(value) && value.length);

// Why a report waiting for triage, promotion or the check of its match has not started, from the last pass. That pass stops at the first report
// it could not admit, so that reason holds every report still waiting; any other wait belongs to its own report.
export function heldReason(row) {
  if (!row.event.data.checking && !["waiting", "awaiting-promotion"].includes(row.event.data.outcome)) return;
  const waits = (statusSection("triageDecision").value?.results ?? []).filter((r) => r.outcome === "waiting");
  const { ticket, waitsOn } = row.event.data, own = waits.find((r) => r.ticket === ticket);
  // A report waiting for another one says so in its title, and allowance does not hold it.
  if (waitsOn) return own?.reason === `waiting for ${waitsOn}` ? undefined : own?.reason;
  const wait = own ?? waits.find((r) => r.admission);
  return wait?.providers?.length > 1 ? "waiting for a triage provider" : wait?.reason;
}
export const triagingNow = (row) => row.event.data.outcome === "triaging";
// Open reports that Forge will still act on.
export const workingReports = (c = config.value) => workingInbox(statusSection("triageReports").value ?? []).map((event) => ({ ...reportRow(event, `open-${event.data.ticketId}`, c), stage: "working" }));

// Starts one report's triage or promotion now, past the triage switch, the quota reserve and the daily limit.
const RunReport = ({ row }) => {
  const d = row.event.data, running = triagingNow(row);
  return html`<${Button} size="sm" icon="play" class="next-run" label=${`Run ${d.ticket} now`} disabled=${busy.value || running || !!d.waitsOn}
    title=${running ? `${d.ticket} is running` : d.waitsOn ? `${d.ticket} waits for ${d.waitsOn}` : `Run ${d.ticket} now: the triage switch, quota reserve and daily limit overridden`} onClick=${() => actions.triageReport(d.ticketId, d.ticket, "run")} />`;
};

// Reports Forge will still act on: the Queue page's Inbox view, each with its state and a button to run it now.
export function InboxReports({ lead }) {
  const [filters, setFilters, query, setQuery] = useListFilters();
  const [order, setOrder] = useListOrder(TICKET_ORDERS, "oldest"), sorted = orderBy(order);
  const all = workingReports(), rows = all.filter((row) => matchesRunFilters(row, filters, query)).toSorted((a, b) => triagingNow(b) - triagingNow(a) || sorted(a, b));
  return html`<${QueuePage} class="queue" tabs=${lead} count=${rows.length}
    filter=${html`<${RunFilters} rows=${all} filters=${filters} query=${query} onFilters=${setFilters} onQuery=${setQuery} order=${{ label: "Report order", value: order, onChange: setOrder, options: TICKET_ORDERS }} />`}>
    <${Section} class="list">
      ${rows.length
        ? html`<${PagedRows} id="queue.inbox" rows=${rows}>${row => html`<${Result} key=${row.id} row=${row} held=${heldReason(row)} decision=${{ actions: html`<${RunReport} row=${row} />` }} />`}<//>`
        : html`<${Empty}>${narrowedBy(filters, query) ? "No reports match." : "No reports waiting for triage."}<//>`}
    <//>
  <//>`;
}

// User reports that have not started: the Queue page's Reports view. Each stays until a run
// launches or it leaves the ready statuses. `lead` is the Queue's view switch.
export function ReadyReports({ lead }) {
  const [filters, setFilters, query, setQuery] = useListFilters();
  const [order, setOrder] = useListOrder(TICKET_ORDERS, "newest"), sorted = orderBy(order);
  const start = startOptions(), tickets = reportTickets(needSection("upNext").value);
  const starting = (row) => !!startingRun(row.key) || openRun(row);
  const rows = tickets.filter((row) => matchesRunFilters(row, filters, query)).toSorted((a, b) => starting(b) - starting(a) || sorted(a, b));
  const { visible, more } = useRowPage("queue.reports", rows);
  const selection = useSelection(visible.map((r) => r.id));
  const picked = visible.filter((r) => selection.picked.includes(r.id));
  const held = picked.map((r) => startHold(r) ?? r.unavailable).find(Boolean);
  return html`<${QueuePage} class="queue" tabs=${lead} count=${rows.length}
    filter=${html`<${RunFilters} rows=${tickets} filters=${filters} query=${query} onFilters=${setFilters} onQuery=${setQuery} epics order=${{ label: "Report order", value: order, onChange: setOrder, options: TICKET_ORDERS }} />`} tools=${html`<${TicketSelection} selection=${selection} />`}>
    <${Section} class="list">
      ${selection.selecting && !!rows.length && html`<${SelectionBar} selection=${selection} what="report tickets" disabled=${busy.value}>
        <${Button} size="sm" icon="play" label="Run selected tickets" disabled=${!picked.length || !!held} title=${held ?? `${overrideText(start.overrideLimits)} and start selected tickets.`} onClick=${() => runSelected(picked, ORIGIN, start, selection.clear)} />
      <//>`}
      ${rows.length
        ? visible.map((row) => html`<${Result} key=${row.id} row=${row} start=${start} progress=${startingRun(row.key)}
            selection=${selection} />`)
        : html`<${Empty}>${tickets.length ? "No tickets match." : "No report tickets waiting to start."}<//>`}
      ${more}
    <//>
  <//>`;
}
// The inbox report a promoted ticket came from, while the recent results still name it: its key.
export const reportOf = (ticketId) => (statusSection("triageResults").value ?? []).find((e) => e.promotedTicket?.taskId === ticketId)?.data.ticket;
