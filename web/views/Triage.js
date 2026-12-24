import { html, useEffect, useState } from "../lib/h.js";
import { config, statusSection, live, busy, actions, launchOperations, TRIAGE_ORIGIN as ORIGIN } from "../lib/store.js";
import { confirmAction } from "../lib/confirmation.js";
import { orderBy, trackerLink, matchesRunFilters, operationText, overrideText, projectLink, promotionLimit, providerName, queueTickets, streamReason, ticketKey, triageSummary } from "../lib/format.js";
import { Button, Field, Input, Slots, Check, Tag, Icon, Empty, Link, Section, Page, RelativeTime } from "../ui/index.js";
import { QueuePage, TicketRow, RunNow, runSelected, startHold, openRun, StartOptions, startOptions, SectionSwitch } from "./Deck.js";
import { useListFilters, useListOrder, TICKET_ORDERS, RunFilters, TicketSelection } from "./Runs.js";
import { useViewState, follow, ticketClick } from "../lib/router.js";

const HINT = "Untrusted inbox reports are checked against each project's tickets and code in a read-only sandbox. Actionable reports that pass the promotion checks become ready tickets in the project, written by Forge code without the report's text. Every open report is listed once by what it waits on: under Needs you until you make a ticket of it, send it through triage again or close it, and under In progress while Forge will act on it. A clear duplicate is confirmed without you once a second check agrees; take one back under Matched tickets.";
const verdictTone = { actionable: "on", "needs-info": "attention", duplicate: "ok", "already-exists": "ok", spam: "label" };
// Tags for the outcomes other than a triage verdict.
const outcomeTag = {
  "triage-failed": ["attention", "failed"], promoted: ["on", "promoted"], "promotion-queued": ["", "queued"],
  "promotion-blocked": ["label", "blocked"], "needs-owner": ["attention", "needs owner"], "promotion-failed": ["attention", "promotion failed"],
  closed: ["label", "closed"], waiting: ["", "waiting"], triaging: ["on", "triaging"], "awaiting-promotion": ["", "to promote"], held: ["attention", "on hold"], matched: ["ok", "matched"],
  confirmed: ["ok", "confirmed"], unconfirmed: ["attention", "not confirmed"],
};
// A verdict in the owner's words; the journal's own wording covers the rest.
const verdictTitle = { spam: () => "Looks like spam", "needs-info": () => "Needs more information", duplicate: (d) => (d.duplicateOf ? `Duplicate of ${d.duplicateOf}${d.unconfirmed ? `, not confirmed: ${d.unconfirmed}` : ""}` : "Duplicate"), "already-exists": () => "Already in the code" };
// The outcomes a second triage can change. The others repeat until the owner acts in the tracker.
const RETRY = ["triaged", "triage-failed", "promotion-blocked", "needs-owner"];

// One inbox's queue on one line: its project, label, state and daily limit.
function InboxLine({ row, owed }) {
  const c = config.value, p = c.projects.find((p) => p.trackerProjectId === row.projectId && p.inbox?.trackerProjectId === row.inboxId);
  const limit = p ? p.inbox.maxPromotionsPerDay : row.limit;
  return html`<div class="triage-inbox">
    <b>${row.project}</b>
    ${row.running ? html`<${Tag} tone="on">triaging<//>` : row.untriaged ? html`<${Tag} tone="attention">${row.untriaged} waiting<//>` : row.synchronized ? html`<${Tag} tone="ok">clear<//>` : html`<${Tag}>not synchronized<//>`}
    ${owed > 0 && html`<${Tag} tone="attention">${owed} ${owed === 1 ? "needs" : "need"} you<//>`}
    <${Tag} tone=${limit === 0 ? "attention" : ""}>${promotionLimit(limit)}<//>
    <${RelativeTime} class="muted" text=${(now) => triageSummary(row, now)} />
  </div>`;
}

// Triage's settings, for the Settings area: each inbox's daily promotion limit and the prompt file.
export function TriageSettings() {
  const c = config.value, rows = statusSection("triageStreams").value || [];
  return html`${rows.map((row) => {
      const index = c.projects.findIndex((p) => p.trackerProjectId === row.projectId && p.inbox?.trackerProjectId === row.inboxId);
      return html`<div class="triage-inbox-settings" key=${row.inboxId}>
        <h3>${row.project} <span class="muted"><${Link} href=${projectLink(c, row.inboxId)}>Inbox<//>, ${row.label} label</span></h3>
        ${index >= 0 && html`<${Field} group label="Promotions per day" hint="Paused stops promotion; eligible reports wait and promote oldest first once allowed.">
          <${Slots} label=${`${row.project} promotions per day`} path=${["projects", index, "inbox", "maxPromotionsPerDay"]} picks=${[5, 10, 20, 40]} unit="per day" offLabel="Paused" unlimited="Unlimited" /><//>`}
      </div>`;
    })}
    <${Field} label="Prompt file on your Mac" hint="Read for each triage run. The project name, scopes, ticket key and report are filled in."><${Input} mono path=${["triage", "promptFile"]} /><//>`;
}

// The report's own title is untrusted, so a report row is titled with its journal outcome instead.
export const outcomeText = (event) => {
  const verdict = event.data.outcome === "triaged" && verdictTitle[event.data.verdict];
  if (verdict) return verdict(event.data);
  const key = event.data.ticket, raw = event.text.startsWith(`${key} `) ? event.text.slice(key.length + 1) : event.text;
  return raw[0].toUpperCase() + raw.slice(1);
};

// What the owner can do with an open report, the likeliest first. Making a ticket sends the report through triage
// again with the owner's decision, so it is promoted past the checks that only exist to ask the owner. Closing cancels
// the tracker ticket. Both of those ask first. Rows and the ticket panel show the same list.
const PROMOTE = ["triaged", "promotion-blocked", "needs-owner"];
// A spam verdict closes nothing until the owner confirms it, or sends the report back through triage with Not spam.
const promoteLabel = { duplicate: "Not a duplicate", "already-exists": "Not in the code", "needs-owner": "Approve" }, closeLabel = { duplicate: "Confirm duplicate", "already-exists": "Confirm and close", spam: "Confirm spam" };
// Why the owner closed a report; with confirmed feedback, the people following it are told.
const CLOSE_REASONS = { label: "Reason", options: [["cannot_reproduce", "Can't reproduce"], ["out_of_scope", "Out of scope"], ["no_action", "Won't change"]] };
export function decisions(d) {
  const key = d.ticket, state = d.outcome === "triaged" ? d.verdict : d.outcome, spam = state === "spam";
  const confirmation = state === "duplicate" && d.duplicateOf ? d.confirmation : undefined;
  const send = (action) => (reason) => actions.triageReport(d.ticketId, key, action, action === "close" ? confirmation : undefined, action === "close" && !confirmation ? reason : undefined);
  const close = { id: "close", icon: "x", label: closeLabel[state] ?? "Close report", name: spam ? `Confirm ${key} is spam` : `Close ${key}`,
    run: () => confirmAction(confirmation
      ? { title: `Confirm ${key} as a duplicate of ${d.duplicateOf}?`, message: `This closes ${key}, links its feedback to ${d.duplicateOf} and adds what it reports there as a comment.`, label: "Confirm duplicate" }
      : spam ? { title: `Close ${key} as spam?`, message: `${key} is cancelled in its inbox${d.feedback ? " and anyone following it is told it was closed" : ""}.`, label: "Confirm spam" }
      : { title: `Close ${key}?`, message: `${key} is cancelled in its inbox and leaves this page. Nothing is created from it.${d.feedback ? " Anyone following it is told the reason." : ""}`, label: "Close report", ...(d.feedback ? { choices: CLOSE_REASONS } : {}) },
    (reason) => send("close")(spam ? "no_action" : reason)) };
  if (spam) return [close, { id: "retry", icon: "sync", label: "Not spam", name: `${key} is not spam: triage it again`, run: send("retry") }];
  return [
    PROMOTE.includes(d.outcome) && { id: "promote", icon: "plus", label: promoteLabel[state] ?? "Create ticket anyway", name: `Make a ticket of ${key}`,
      run: () => confirmAction({ title: `Make a ticket of ${key}?`, message: `${key} is triaged again with your decision and becomes a ticket in ${d.project} that automation can start. It is still stopped if it reads as spam or fails the safety review.`, label: "Create ticket" }, send("promote")) },
    RETRY.includes(d.outcome) && { id: "retry", icon: "sync", label: "Triage again", name: `Triage ${key} again`, run: send("retry") },
    close,
  ].filter(Boolean);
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
function Result({ row, selection, start, progress, decision, held }) {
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

// A ticket that confirmed matches point at, with a link to each of its reports and who confirmed it. The menu takes a match back.
const undoMatch = (row, r) => confirmAction({ title: `${r.key} is not a duplicate of ${row.key}?`, message: `${r.key} reopens and is triaged again into a ticket of its own. Its link to ${row.key} and the comment it added there are removed.`, label: "Not a duplicate" }, () => actions.triageReport(r.ticketId, r.key, "promote"));
const MatchedTicket = ({ row }) => html`<${TicketRow} ticket=${{ ...row, id: row.ticketId, labels: [] }} project=${{ name: row.project }} badge=${html`<${Tag} tone="ok">${row.reports.length} ${row.reports.length === 1 ? "report" : "reports"}<//>`} plain menu
  secondaryActions=${row.reports.filter((r) => r.confirmedBy).map((r) => html`<${Button} key=${r.ticketId} size="sm" icon class="next-run" aria-label=${`Undo ${r.key}: not a duplicate`} title=${`Undo ${r.key}: not a duplicate`} disabled=${busy.value} onClick=${() => undoMatch(row, r)}><${Icon} name="plus" /><span class="next-action-label">Undo ${r.key}</span><//>`)}>
  ${row.reports.map((r) => html`<span class="report-link" key=${r.ticketId}><${DuplicateLink} of=${r.key} label=${r.key} />${r.confirmedBy && ` by ${r.confirmedBy === "forge" ? "Forge" : "you"}`}</span>`)}<${RelativeTime} class="muted" at=${row.createdAt} form="age" title=${new Date(row.createdAt).toLocaleString()} />
<//>`;

// Reports also arrive directly in the delivery project. A journal entry supplies provenance
// when available, and its listing decision wins over a stale Up next snapshot.
function reportTickets(c) {
  const rows = new Map();
  for (const t of queueTickets(statusSection("upNext").value)) {
    if (t.automationReady && t.labels?.includes("from-user-report") && !openRun(t)) rows.set(t.id, t);
  }
  // Apply the newest decision last, including a removal after a launch.
  for (const event of (statusSection("triageResults").value ?? []).toReversed()) {
    const t = event.promotedTicket;
    if (!t) continue;
    if (t.listed) rows.set(t.taskId, { ...t, id: t.taskId, event, createdAt: event.time });
    else rows.delete(t.taskId);
  }
  return [...rows.values()].map((t) => ({ ...t, reportTicket: true, project: c.projects.find((p) => p.trackerProjectId === t.projectId) }));
}
const pendingFor = (t) => launchOperations.value.find((op) => ["queued", "running"].includes(op.state) && ticketKey(op.input.ticket) === ticketKey(t.key));
const narrowedBy = (filters, query) => query.trim() || Object.values(filters).some((value) => Array.isArray(value) && value.length);

// Why a report waiting for triage, promotion or the check of its match has not started, from the last pass. That pass stops at the first report
// it could not admit, so that reason holds every report still waiting; any other wait belongs to its own report.
function heldReason(row) {
  if (!row.event.data.checking && !["waiting", "awaiting-promotion"].includes(row.event.data.outcome)) return;
  const waits = (statusSection("triageDecision").value?.results ?? []).filter((r) => r.outcome === "waiting");
  const { ticket, waitsOn } = row.event.data, own = waits.find((r) => r.ticket === ticket);
  // A report waiting for another one says so in its title, and allowance does not hold it.
  if (waitsOn) return own?.reason === `waiting for ${waitsOn}` ? undefined : own?.reason;
  const wait = own ?? waits.find((r) => r.admission);
  return wait?.providers?.length > 1 ? "waiting for a triage provider" : wait?.reason;
}
const triagingNow = (row) => row.event.data.outcome === "triaging";
// Open reports that Forge will still act on.
const workingReports = (c = config.value) => (statusSection("triageReports").value || []).filter((event) => event.data.stage === "working").map((event) => ({ ...reportRow(event, `open-${event.data.ticketId}`, c), stage: "working" }));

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
        ? rows.map((row) => html`<${Result} key=${row.id} row=${row} held=${heldReason(row)} decision=${{ actions: html`<${RunReport} row=${row} />` }} />`)
        : html`<${Empty}>${narrowedBy(filters, query) ? "No reports match." : "No reports waiting for triage."}<//>`}
    <//>
  <//>`;
}
export const inboxReportCount = () => workingReports().length;

// User reports that have not started: the Queue page's Reports view. Each stays until a run
// launches or it leaves the ready statuses. `lead` is the Queue's view switch.
export function ReadyReports({ lead }) {
  const [filters, setFilters, query, setQuery] = useListFilters();
  const [order, setOrder] = useListOrder(TICKET_ORDERS, "newest"), sorted = orderBy(order);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState([]);
  const start = startOptions(), tickets = reportTickets(config.value);
  const starting = (row) => !!pendingFor(row) || openRun(row);
  const rows = tickets.filter((row) => matchesRunFilters(row, filters, query)).toSorted((a, b) => starting(b) - starting(a) || sorted(a, b));
  const visibleIds = JSON.stringify(rows.map((r) => r.id).toSorted());
  useEffect(() => {
    const visible = new Set(JSON.parse(visibleIds));
    setSelected((previous) => previous.every((id) => visible.has(id)) ? previous : previous.filter((id) => visible.has(id)));
  }, [visibleIds]);
  const picked = rows.filter((r) => selected.includes(r.id));
  const held = picked.map((r) => startHold(r) ?? r.unavailable).find(Boolean);
  return html`<${QueuePage} class="queue" tabs=${lead} count=${rows.length}
    filter=${html`<${RunFilters} rows=${tickets} filters=${filters} query=${query} onFilters=${setFilters} onQuery=${setQuery} epics order=${{ label: "Report order", value: order, onChange: setOrder, options: TICKET_ORDERS }} />`} tools=${html`<${TicketSelection} selecting=${selecting} onChange=${() => { setSelecting(!selecting); setSelected([]); }} />`}>
    <${Section} class="list">
      ${selecting && !!rows.length && html`<div class="selection-bar">
        <${Check} label="Select visible" aria-label="Select visible report tickets" checked=${picked.length === rows.length} indeterminate=${picked.length > 0 && picked.length < rows.length} disabled=${busy.value} onChange=${() => setSelected(picked.length === rows.length ? [] : rows.map((r) => r.id))} />
        <span class="muted">${picked.length} selected</span>
        <${Button} size="sm" icon="play" label="Run selected tickets" disabled=${!picked.length || !!held} title=${held ?? `${overrideText(start.overrideLimits)} and start selected tickets.`} onClick=${() => runSelected(picked, ORIGIN, start, () => setSelected([]))} />
      </div>`}
      ${rows.length
        ? rows.map((row) => html`<${Result} key=${row.id} row=${row} start=${start} progress=${pendingFor(row)}
            selection=${selecting && html`<${Check} aria-label=${`Select ${row.key}`} checked=${selected.includes(row.id)} disabled=${busy.value} onChange=${(e) => setSelected((previous) => e.target.checked ? [...previous, row.id] : previous.filter((id) => id !== row.id))} />`} />`)
        : html`<${Empty}>${tickets.length ? "No tickets match." : "No report tickets waiting to start."}<//>`}
    <//>
  <//>`;
}
// The inbox report a promoted ticket came from, while the recent results still name it: its key.
export const reportOf = (ticketId) => (statusSection("triageResults").value ?? []).find((e) => e.promotedTicket?.taskId === ticketId)?.data.ticket;
export const readyReportCount = () => reportTickets(config.value).length;

// The Sources page's Inbox triage view; `lead` is its view switch.
export function Triage({ lead } = {}) {
  const [filters, setFilters, query, setQuery] = useListFilters();
  const [order, setOrder] = useViewState("inbox.order", "newest");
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
      ${streams.length ? streams.map((row) => html`<${InboxLine} key=${row.inboxId} row=${row} owed=${attention.filter((r) => r.event.data.inboxId === row.inboxId).length} />`) : html`<p class="muted">No project has an inbox.</p>`}
      ${(decision?.providers ?? []).map(({ provider, reason }) => html`<div class="triage-inbox triage-provider" key=${provider}>
        <b>${providerName(provider)}</b><span class="muted" title=${reason}>${reason === "selected" ? "selected on the last pass" : streamReason(reason)}</span>
      </div>`)}
    <//>
    <${Section} title="Needs you" count=${owed.length || null}>
      ${owed.length
        ? owed.map((row) => html`<${Result} key=${row.id} row=${row} decision=${decide(row)} />`)
        : html`<${Empty}>${narrowed ? "No reports match." : "No open report needs you."}<//>`}
    <//>
    ${moving.length > 0 && html`<${Section} title="In progress" count=${moving.length}>
      ${moving.map((row) => html`<${Result} key=${row.id} row=${row} held=${heldReason(row)} decision=${row.event.data.checking && decide(row)} />`)}
    <//>`}
    ${matched.length > 0 && html`<${Section} title="Matched tickets" count=${matched.length}>
      ${matched.map((row) => html`<${MatchedTicket} key=${row.id} row=${row} />`)}
    <//>`}
    <${Section} title="History" count=${history.length || null}>
      ${history.length
        ? history.map((row) => html`<${Result} key=${row.id} row=${row} />`)
        : html`<${Empty}>${narrowed ? "No results match." : "No reports triaged yet."}<//>`}
    <//>
  <//>`;
}
