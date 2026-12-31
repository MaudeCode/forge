import { html } from "../lib/h.js";
import { confirmAction } from "../lib/confirmation.js";
import { projectLink, promotionLimit, triageSummary, orderBy, providerName, streamReason } from "../lib/format.js";
import { follow } from "../lib/router.js";
import { config, statusSection, actions, busy, live } from "../lib/store.js";
import { ProjectIcon, ActionRow, Tag, RelativeTime, Button, Icon, Page, Empty, Section } from "../ui/index.js";
import { useListFilters, useListOrder, matchesRunFilters, RunFilters } from "../components/ListFilters.js";
import { DuplicateLink, reportRow, workingReports, triagingNow, narrowedBy, Result, decide, heldReason } from "../components/Reports.js";
import { PagedRows, TicketRow } from "../components/Rows.js";
import { SectionSwitch, StartOptions } from "../components/StartControls.js";

const HINT = "Untrusted inbox reports are checked against each project's tickets and code in a read-only sandbox. Actionable reports that pass the promotion checks become ready tickets in the project, written by Forge code without the report's text. Every open report is listed once by what it waits on: under Needs you until you make a ticket of it, send it through triage again or close it, and under In progress while Forge will act on it. A clear duplicate is confirmed without you once a second check agrees; take one back under Matched tickets.";

// One inbox's queue on one line: its project, label, state and daily limit.
function InboxLine({ row, owed }) {
  const c = config.value, p = c.projects.find((p) => p.trackerProjectId === row.projectId && p.inbox?.trackerProjectId === row.inboxId);
  const limit = p ? p.inbox.maxPromotionsPerDay : row.limit;
  const href = row.inboxId && projectLink(c, row.inboxId);
  return html`<${ActionRow} class="triage-inbox" label=${row.project} link=${href && { href, target: "_blank", rel: "noopener noreferrer" }} openLabel="Open inbox"
    menu=${html`<${Button} href="/settings/sources" onClick=${follow} label="Triage settings" icon="gear" />`}>
    <${ProjectIcon} name=${row.project} /><b>${row.project}</b>
    ${row.running ? html`<${Tag} tone="on">triaging<//>` : row.untriaged ? html`<${Tag} tone="attention">${row.untriaged} waiting<//>` : row.synchronized ? html`<${Tag} tone="ok">clear<//>` : html`<${Tag}>not synchronized<//>`}
    ${owed > 0 && html`<${Tag} tone="attention">${owed} ${owed === 1 ? "needs" : "need"} you<//>`}
    <${Tag} tone=${limit === 0 ? "attention" : ""}>${promotionLimit(limit)}<//>
    <${RelativeTime} class="muted" text=${(now) => triageSummary(row, now)} />
  <//>`;
}

// A ticket that confirmed matches point at, with a link to each of its reports and who confirmed it. The menu takes a match back.
const undoMatch = (row, r) => confirmAction({ title: `${r.key} is not a duplicate of ${row.key}?`, message: `${r.key} reopens and is triaged again into a ticket of its own. Its link to ${row.key} and the comment it added there are removed.`, label: "Not a duplicate" }, () => actions.triageReport(r.ticketId, r.key, "promote"));
const MatchedTicket = ({ row }) => html`<${TicketRow} ticket=${{ ...row, id: row.ticketId, labels: [] }} project=${{ name: row.project }} badge=${html`<${Tag} tone="ok">${row.reports.length} ${row.reports.length === 1 ? "report" : "reports"}<//>`} plain menu
  secondaryActions=${row.reports.filter((r) => r.confirmedBy).map((r) => html`<${Button} key=${r.ticketId} size="sm" icon class="next-run" aria-label=${`Undo ${r.key}: not a duplicate`} title=${`Undo ${r.key}: not a duplicate`} disabled=${busy.value} onClick=${() => undoMatch(row, r)}><${Icon} name="plus" /><span class="next-action-label">Undo ${r.key}</span><//>`)}>
  ${row.reports.map((r) => html`<span class="report-link" key=${r.ticketId}><${DuplicateLink} of=${r.key} label=${r.key} />${r.confirmedBy && ` by ${r.confirmedBy === "forge" ? "Forge" : "you"}`}</span>`)}<${RelativeTime} class="muted" at=${row.createdAt} form="age" title=${new Date(row.createdAt).toLocaleString()} />
<//>`;

// The Sources page's Inbox triage view; `lead` is its view switch.
export function Triage({ lead } = {}) {
  const [filters, setFilters, query, setQuery] = useListFilters();
  const [order, setOrder] = useListOrder();
  const c = config.value;
  const streams = statusSection("triageStreams").value || [], results = statusSection("triageResults").value || [];
  // Each open report is listed once from the inbox's live state, so newer results never push it out. Needs you: the
  // reports no later pass acts on. In progress: the ones Forge still will; the owner can settle a match before its check.
  // History: the recent results as their reports, titled with their outcome. Promoted tickets waiting to start are
  // on the Queue page.
  const report = (event, id) => reportRow(event, id, c);
  const open = (statusSection("triageReports").value || []).map((event) => ({ ...report(event, `open-${event.data.ticketId}`), stage: event.data.stage }));
  const attention = open.filter((row) => row.stage === "owner"), working = workingReports(c);
  const activity = results.map((event) => report(event, `report-${event.id}`));
  const shown = (list) => list.filter((row) => matchesRunFilters(row, filters, query)).toSorted(orderBy(order));
  // `label` carries the report keys, so searching for a report finds the ticket it is matched to.
  const matched = shown((statusSection("triageMatches").value || []).map((m) => ({ ...m, id: `matched-${m.ticketId}`, createdAt: m.at, label: m.reports.map((r) => r.key).join(" ") })));
  const history = shown(activity), owed = shown(attention), moving = shown(working).toSorted((a, b) => triagingNow(b) - triagingNow(a));
  if (!c.triage && !streams.length)
    return html`<${Page} narrow title="Sources">
      ${lead}
      <${Empty}>No inboxes. Add <code>inbox</code> and <code>scopes</code> to a project and a <code>triage</code> section to the config file to turn triage on.<//>
    <//>`;
  const narrowed = narrowedBy(filters, query);
  // A report triaged but not yet a ticket, or whose match is not checked yet, is work for Triage now too; one queued behind the daily limit is not.
  const waiting = streams.some((row) => row.untriaged) || working.some((row) => row.event.data.outcome === "awaiting-promotion" || row.event.data.checking), triaging = streams.some((row) => row.running);
  const decision = statusSection("triageDecision").value;
  return html`<${Page} title="Sources" hint=${HINT} tabs=${lead}
    actions=${html`${c.triage && html`<${SectionSwitch} kind="triage" label="Inbox triage" on="Triage on" off="Triage paused" /><${StartOptions} limits=${["reserve"]} />`}`} filter=${html`<${RunFilters} rows=${[...open, ...activity]} filters=${filters} query=${query} onFilters=${setFilters} onQuery=${setQuery} order=${{ label: "Result order", value: order, onChange: setOrder }} />`}>
    <${Section} title="Inboxes" class="triage-inboxes" aside=${html`<${Button} size="sm" icon="play" label="Triage waiting reports now" title=${triaging ? "Triage is running" : waiting ? "Triage waiting reports now, once past the pause and the quota reserve" : "No reports are waiting"} disabled=${busy.value || !waiting || triaging} onClick=${actions.triageNow} /><a class="btn btn-sm btn-icon" href="/settings/sources" onClick=${follow} aria-label="Triage settings" title="Triage settings"><${Icon} name="gear" /></a>`}>
      ${c.triage && !live.value.triage && html`<p class="hint tone-attention"><${Icon} name="alert" /> Triage is paused. New reports wait until it is turned on.</p>`}
      ${streams.length ? html`<${PagedRows} id="triage.streams" rows=${streams}>${row => html`<${InboxLine} key=${row.inboxId} row=${row} owed=${attention.filter((r) => r.event.data.inboxId === row.inboxId).length} />`}<//>` : html`<p class="muted">No project has an inbox.</p>`}
      ${(decision?.providers ?? []).map(({ provider, reason }) => html`<div class="triage-inbox triage-provider" key=${provider}>
        <b>${providerName(provider)}</b><span class="muted" title=${reason}>${reason === "selected" ? "selected on the last pass" : streamReason(reason)}</span>
      </div>`)}
    <//>
    <${Section} title="Needs you" count=${owed.length || null}>
      ${owed.length
        ? html`<${PagedRows} id="triage.owed" rows=${owed}>${row => html`<${Result} key=${row.id} row=${row} decision=${decide(row)} />`}<//>`
        : html`<${Empty}>${narrowed ? "No reports match." : "No open report needs you."}<//>`}
    <//>
    ${moving.length > 0 && html`<${Section} title="In progress" count=${moving.length}>
      <${PagedRows} id="triage.moving" rows=${moving}>${row => html`<${Result} key=${row.id} row=${row} held=${heldReason(row)} decision=${row.event.data.checking && decide(row)} />`}<//>
    <//>`}
    ${matched.length > 0 && html`<${Section} title="Matched tickets" count=${matched.length}>
      <${PagedRows} id="triage.matched" rows=${matched}>${row => html`<${MatchedTicket} key=${row.id} row=${row} />`}<//>
    <//>`}
    <${Section} title="History" count=${history.length || null}>
      ${history.length
        ? html`<${PagedRows} id="triage.history" rows=${history}>${row => html`<${Result} key=${row.id} row=${row} />`}<//>`
        : html`<${Empty}>${narrowed ? "No results match." : "No reports triaged yet."}<//>`}
    <//>
  <//>`;
}
