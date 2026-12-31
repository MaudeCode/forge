import { html, useState, useRef } from "../lib/h.js";
import { confirmAction } from "../lib/confirmation.js";
import { providerName, overrideText, operationText, ticketRefusal, isOpen, stateLabel, toneOf, holdNote, planHold, planLaunchBlock, modelName, ticketLink, ticketKey, orderBy, heldRows, hasRunFilters, projectOf, safeLink, isActive, duration, ago, waitingReason, runTitle, RUN_KINDS, providerOf, providerIcon, prLabel, threadLink } from "../lib/format.js";
import { ticketPanel, ticketClick, useViewState, follow, followRun } from "../lib/router.js";
import { needSection, statusSection, actions, showBlockedChoice, retryRequest, launchOperations, jobs, config, busy, pendingRun, runtimeShortName, runtimeName } from "../lib/store.js";
import { ActionRow, Button, Mark, RowBody, Meta, Tag, Popover, Icon, Empty, RelativeTime, Section } from "../ui/index.js";
import { matchesRunFilters, SelectionCheck } from "./ListFilters.js";
import { DismissPlanTicket, Fold } from "./QueueShell.js";
import { Investigate, forceStart, planProviderBadge, startHold, RunNow, answerable } from "./StartControls.js";

// What a request starts. An Epic request carries only its ID, so its name comes from the current status.
export const requestName = ({ upstream, ticket, epic, reconcile }) => {
  if (reconcile) return `Investigate ${ticket}`;
  if (!epic) return upstream || ticket;
  const known = [...(needSection("epics").value ?? []), ...(statusSection("plans").value ?? []).flatMap(p => p.epic ?? [])].find(e => e.id === epic);
  return `Epic ${known?.title ?? epic}`;
};

function Operation({ op }) {
  const commands = html`<${OperationActions} op=${op} />`;
  return html`<${ActionRow} label="Request actions" menu=${!["queued", "running"].includes(op.state) && commands} class=${`operation ${op.state}`} role="status">
    ${op.state === "running" && html`<i class="spinner"></i>`}
    <span><b class="key">${requestName(op.input) || "Next eligible ticket"}</b> · ${op.input.provider ? providerName(op.input.provider) : op.input.model} · ${overrideText(op.input.overrideLimits)}<br />${operationText(op)}${op.state === "uncertain" && html` <span class="muted">This request will not be resent automatically.</span>`}</span>
    ${commands}
  <//>`;
}

// What can be done with a request that ended without starting. The request row and the notification area share these.
export function OperationActions({ op }) {
  const d = op.result?.data, held = ticketRefusal(op);
  return html`${held && html`<${Investigate} held=${held} onStart=${() => actions.dismissOperation(op.id)} />`}
    ${!op.choiceHandled && d?.reason === "blocked-ticket-plan-required" && html`<${Button} size="sm" icon="checklist" label="Choose how to run it" onClick=${() => showBlockedChoice(op.id)} />`}
    ${op.notReceived && html`<${Button} size="sm" icon="sync" label="Retry saved request" onClick=${() => retryRequest(op.id)} />`}
    ${!["queued", "running"].includes(op.state) && html`<${Button} variant="ghost" size="sm" icon="x" label=${`Dismiss ${requestName(op.input) || "request"}`} onClick=${() => actions.dismissOperation(op.id)} />`}`;
}

export function Operations({ list = launchOperations.value } = {}) {
  return list.map((op) => html`<${Operation} key=${op.id} op=${op} />`);
}

// A chain's or an Epic's tickets: each one's state, what it waits for, and why it will not start. `plan.state` is
// missing on an Epic that has not started; `show` narrows the rows without changing what they wait for.
export function PlanRows({ plan, show = () => true }) {
  const all = plan.target ? [...plan.tickets, plan.target] : plan.tickets, byId = new Map(all.map((t) => [t.id, t]));
  const dismissedIds = new Set(plan.dismissed ?? []);
  // Tickets of one project need no icon each; their plan's row has it.
  const mixed = new Set(all.map((t) => t.projectId)).size > 1;
  const settled = (x) => !x || x.done || dismissedIds.has(x.id);
  const jobByTask = new Map(jobs.value.filter(isOpen).map((j) => [j.taskId, j]));
  const state = (t, job, blocked, dismissed) => {
    if (t.done) return ["Done", "ok", ""];
    if (dismissed) return ["Dismissed", "", ""];
    if (job) return [stateLabel(job.state), toneOf(job.state), ""];
    if (plan.state && plan.state !== "active") return ["Not run", "", ""];
    if (blocked) return ["Needs you", "attention", holdNote(blocked)];
    const ahead = t.blockedBy.filter((id) => !settled(byId.get(id))).map((id) => byId.get(id)?.key ?? "?");
    if (t === plan.target && plan.tickets.some((x) => !settled(x))) return ["Last", "", "after every ticket above"];
    if (ahead.length) return ["Waits", "", `after ${ahead.join(", ")}`];
    return [plan.queued ? "" : "Next", "attention", holdNote(planHold(t)) ?? (plan.state ? "waiting for a slot" : "")];
  };
  // A ticket a running chain or Epic keeps waiting can be started by name: every limit overridden, on the
  // page's provider and model choice. The plan stays as it is and goes on when the run finishes.
  const startNow = (t) => forceStart(t.key);
  const reasons = (t) => [
    t.runnable === false && { code: "project-not-included", reason: "Its project is not included in Forge" },
    t.automationReady === false ? { reason: t.readiness?.reasons?.map((r) => r.message).join("; ") || "Automation readiness is off" } : t.hold && { code: "on-hold", reason: t.hold },
  ].filter(Boolean);
  return all.filter(show).map((t) => {
    const dismissed = dismissedIds.has(t.id);
    const job = jobByTask.get(t.id), blocked = !job && !dismissed && plan.state === "active" && planLaunchBlock(t, plan);
    const [label, tone, note] = state(t, job, blocked, dismissed);
    // The scheduler writes the same not-included note, so a repeated reason shows once.
    const detail = [...new Set([note || (job ? modelName(config.value, job) : ""), t.outside && "outside this Epic", ...(t.done || dismissed || job ? [] : reasons(t).map(holdNote))])].filter(Boolean).join(" · ");
    // The row opens the ticket in Forge's panel, which lists its runs; a modified or middle click keeps the tracker tab.
    const waiting = label === "Next" && !t.done && !dismissed && !job && plan.state === "active" && !blocked;
    // The short reason is the row's; hovering or opening the ticket gives the scheduler's own words.
    const full = [blocked?.reason ?? t.note, ...(t.done || dismissed || job ? [] : reasons(t).map((r) => r.reason))].filter(Boolean).join(" · ");
    const link = ticketTarget(t);
    const fix = (blocked || waiting) && (blocked
      ? html`${t.runnable !== false && html`<${Investigate} held=${{ ...blocked, key: t.key, id: t.id }} />`}<${DismissPlanTicket} planIds=${[plan.id]} ticket=${t} class="next-run" />`
      : html`<${Button} size="sm" icon="play" class="next-run" label=${`Start ${t.key} now: every limit overridden`} disabled=${busy.value || pendingRun(t.key)} onClick=${() => startNow(t)} />`);
    return html`<${ActionRow} as="a" class="chain-row" key=${t.id} data-anchor=${t.key} ...${link}
      link=${!plan.queued && link} copy=${!plan.queued && keyForCopy(t.key)} label=${t.key} openLabel="Open ticket" menu=${fix}>
      <${Mark} tone=${label ? tone : ""} label=${label || "Queued"} /><${RowBody} title=${html`<b class="key">${t.key}</b> ${t.title}`}>${html`<${Meta} project=${mixed ? projectOf(config.value, t)?.name : undefined} automationReady=${t.automationReady} model=${plan.queued ? planProviderBadge(plan) : undefined}><span class="row-key">${t.key}</span>${label && html`<${Tag} tone=${tone}>${label}<//>`}${detail && html`<span class="meta-detail" title=${full || undefined}>${detail}</span>`}<//>`}<//>
    <//>${(blocked || waiting) && html`<span class=${`chain-fix${blocked && t.runnable !== false ? " multi" : ""}`} key=${`${t.id}-fix`}>${fix}</span>`}`;
  });
}

// One gesture for all actionable rows. Swiping discloses the existing controls, never
// executes a command. Keep vertical scrolling, drag handles and the system edge gesture.
export function swipeActions(event) {
  if (event.touches.length !== 1 || event.target.closest("button, input, .grip, .next-actions")) return;
  const row = event.currentTarget;
  if (row.querySelector('input[type="checkbox"]')) return;
  const start = event.touches[0];
  if (start.clientX < 24) return;
  const controller = new AbortController();
  const stop = () => controller.abort();
  const move = e => {
    const finger = e.touches[0];
    if (e.touches.length !== 1 || Math.abs(finger.clientY - start.clientY) > 18) return stop();
    const distance = start.clientX - finger.clientX;
    if (distance < -12) { row.classList.remove("swiped"); return stop(); }
    if (distance < 48) return;
    stop();
    if (e.cancelable) e.preventDefault();
    const menu = row.querySelector(".next-more button");
    if (menu?.getClientRects().length) {
      if (menu.getAttribute("aria-expanded") !== "true") menu.click();
      return;
    }
    // A phone row keeps its secondary actions out of sight until now; a row without any names its main one.
    const secondary = row.querySelector(".next-secondary");
    const action = (secondary && !secondary.getClientRects().length ? secondary : row).querySelector(".next-secondary > a, button:not(:disabled)");
    if (!action) return;
    row.classList.add("swiped");
    // A swipe is a touch: no focus ring, and no tooltip over the header.
    action.focus({ preventScroll: true, focusVisible: false });
    // Safari takes focus off the revealed action as another one is pressed, so a blur must not put them away.
    const away = new AbortController();
    const putAway = e => { if (row.contains(e.target)) return; row.classList.remove("swiped"); away.abort(); };
    for (const name of ["pointerdown", "focusin"]) document.addEventListener(name, putAway, { signal: away.signal });
  };
  row.addEventListener("touchmove", move, { signal: controller.signal, passive: false });
  for (const name of ["touchend", "touchcancel"]) row.addEventListener(name, stop, { signal: controller.signal });
}

// The actions that follow a row's main one: beside it where the row has room, behind one More button where it has not.
// On a phone the Queue's rows show neither: a left swipe brings the actions in, and the ticket's or Epic's panel has
// them too. `menu` keeps the More button at every width, for actions no panel has.
// Each action carries a `.next-action-label`, which the menu shows beside its icon.
export function RowActions({ label, menu = false, children }) {
  const [open, setOpen] = useState(false), button = useRef();
  return html`${!menu && html`<div class="next-secondary">${children}</div>`}
    <span ref=${button} class=${menu ? "next-more next-more-always" : "next-more"}><${Button} size="sm" icon="kebab" class="next-run" label=${label} aria-expanded=${open} onClick=${() => setOpen(!open)} /></span>
    <${Popover} closeOnAction class="next-menu" open=${open} onClose=${() => setOpen(false)} anchor=${button} label=${label} width=${220}>
      ${children}
    <//>`;
}

const keyForCopy = key => ticketKey(key ?? "") && { label: "Ticket key", text: key };
// A plain click opens the panel. The link itself keeps the tracker's address for a new tab.
export const ticketTarget = t => {
  const key = ticketKey(t.key ?? "");
  return { href: ticketLink(config.value, { taskId: t.id, projectId: t.projectId }), target: "_blank", rel: "noopener noreferrer",
    "aria-current": key && ticketPanel.value === key ? "true" : undefined, onClick: ticketClick(key) };
};

// One ticket in a list: key and title linking to the tracker, its facets, and the actions beside it.
// The queue, session and triage lists share this row; Start stays visible and secondary actions use a mobile popover.
// `badge`, such as a triage outcome, leads the facet line, so the row stays as tall as any other.
// A `plain` row is not a startable ticket, so it has no difficulty to warn about. `toggle` makes the row's body a
// disclosure button instead of a link; `expanded` is left unset when there is nothing to open.
// With a `link` as well, the chevron alone is the disclosure and the body stays the link.
// `mark` leads the row with its state at a glance.
export function TicketRow({ ticket: t, project, children, actions, secondaryActions, menu = false, selection, badge, plain, link, meta, toggle, mark, context, openLabel = "Open ticket" }) {
  const label = `More actions for ${t.key ?? (typeof t.title === "string" ? t.title : t.name ?? "")}`.trim();
  const body = html`<${RowBody} tip=${typeof t.title === "string" ? t.title : undefined} title=${t.key ? html`<b class="key">${t.key}</b> ${t.title}` : t.title}>
    <${Meta} project=${project?.name ?? t.project ?? t.projectId} automationReady=${t.automationReady} priority=${t.priority} difficulty=${plain ? undefined : t.difficulty || false} labels=${t.labels ?? []} highlight=${(project?.priorityLabels ?? []).flat()} ...${meta}>${t.key && html`<span class="row-key">${t.key}</span>`}${badge}${children}<//>
  <//>`;
  const target = link ?? ticketTarget(t);
  const select = menu => selection && html`<${SelectionCheck} menu=${menu} selection=${selection} id=${t.id} name=${t.key} />`;
  const commands = html`${context}
    ${toggle && !toggle.disabled && html`<${Button} icon=${toggle.expanded ? "arrowUp" : "arrowDown"} label=${toggle.expanded ? "Hide tickets" : "Show tickets"} onClick=${toggle.onClick} />`}
    ${actions}${secondaryActions}${select(true)}`;
  return html`<${ActionRow} label=${label} link=${target} openLabel=${openLabel} menu=${commands}
    copy=${keyForCopy(t.key)} class="next" onTouchStart=${actions || secondaryActions ? swipeActions : undefined} key=${t.id} data-anchor=${link?.href ?? t.key ?? t.id}>
    ${select(false)}
    ${toggle && link
      ? html`<button type="button" class="next-toggle next-chevron" aria-label=${toggle.label} title=${toggle.label} aria-expanded=${toggle.expanded} disabled=${toggle.disabled} onClick=${toggle.onClick}><${Icon} name="chevronRight" /></button>${mark}<a class="next-ticket next-wrap" ...${link}>${body}</a>`
      : toggle
      ? html`<button type="button" class="next-ticket next-toggle next-wrap" aria-expanded=${toggle.expanded} disabled=${toggle.disabled} onClick=${toggle.onClick}><${Icon} name="chevronRight" />${body}</button>`
      : html`${mark}<a class="next-ticket" ...${target}>${body}</a>`}
    ${(actions || secondaryActions) && html`<div class="next-actions">${actions}
      ${secondaryActions && html`<${RowActions} label=${label} menu=${menu}>${secondaryActions}<//>`}
    </div>`}
  <//>`;
}

// The whole list renders a page of rows at a time: a phone should not lay out hundreds it has not scrolled to.
const UP_NEXT_PAGE = 60;
function showMore(total, shown, pageSize, onClick) {
  const rest = total - shown;
  if (rest <= 0) return null;
  const label = pageSize ? `Show ${Math.min(pageSize, rest)} more of ${rest}` : `Show all ${total}`;
  return html`<${Button} variant="ghost" size="sm" onClick=${onClick}>${label}<//>`;
}

export function useRowPage(id, rows, limit = Infinity) {
  const [pages, setPages] = useViewState(`${id}.pages`, 1);
  const size = limit === Infinity ? pages * UP_NEXT_PAGE : limit;
  const more = limit === Infinity && showMore(rows.length, size, UP_NEXT_PAGE, () => setPages(pages + 1));
  return { visible: rows.slice(0, size), more };
}

// Non-selectable lists can render the window directly. Bulk actions also need its visible IDs.
export function PagedRows({ id, rows, children }) {
  const { visible, more } = useRowPage(id, rows);
  return html`${visible.map(children)}${more}`;
}

// One list of `{ tickets, held, onHold }` rows. `list` is null until the queue has been read; `optional` leaves out a list with
// no row to show. `id` keeps whether this list is closed and how far it was opened.
function QueueRows({ id, title, hint, list, optional, limit, filters, query, start, order, children }) {
  const c = config.value,
    matches = t => matchesRunFilters(t, filters, query),
    ready = (list?.tickets ?? []).filter(t => !startHold(t)),
    tickets = ready.filter(matches).toSorted(orderBy(order)),
    held = heldRows(list).filter(t => !startHold(t) && matches(t)).toSorted(orderBy(order)),
    all = limit === Infinity;
  const page = useRowPage(id, tickets, limit);
  // Page in display order so expanding never inserts tickets above an earlier group.
  const byReason = h => h.reason, groups = all ? Object.groupBy(held, byReason) : {};
  const heldPage = useRowPage(`${id}.held`, Object.values(groups).flat(), limit);
  const project = (id) => c.projects.find((p) => p.trackerProjectId === id);
  if (optional && !tickets.length && !held.length) return null;
  return html`<${Fold} id=${id} title=${title} hint=${hint} count=${list ? tickets.length : null}>
    ${!list
      ? html`<${Empty}>The queue has not been read yet.<//>`
      : tickets.length
        ? html`${page.visible.map((t) => html`<${TicketRow} key=${t.id} ticket=${t} project=${project(t.projectId)} actions=${html`<${RunNow} ticket=${t} ...${start} />`}>
            ${t.after?.length > 0 && html`<b class="tone-attention">after ${t.after.join(", ")}</b>`}
          <//>`)}
          ${page.more}`
        : html`<${Empty}>${ready.length || query.trim() || hasRunFilters(filters) ? held.length ? "No ready tickets match." : "No tickets match." : "Nothing is ready to start."}<//>`}
    ${all && held.length > 0 && html`<h3 class="held-title">Held back<small>${held.length}</small></h3>
      ${Object.entries(Object.groupBy(heldPage.visible, byReason)).map(([reason, list]) => html`<div class="held-group" key=${reason}>
        <p class="held-reason">${reason}<small>${groups[reason].length}</small></p>
        ${list.map(h => {
          const link = { href: `?ticket=${encodeURIComponent(ticketKey(h.key))}`, onClick: ticketClick(ticketKey(h.key)) };
          const fix = h.conflict === "artifacts" ? html`<${Investigate} held=${h} quiet />` : answerable(h) && html`<${RunNow} ticket=${h} held=${answerable(h)} ...${start} />`;
          return html`<${ActionRow} class="held" key=${h.key} label=${h.key} copy=${keyForCopy(h.key)} link=${link} openLabel="Open ticket" menu=${fix}>
            <a class="held-ticket" data-anchor=${h.key} aria-current=${ticketPanel.value === h.key ? "true" : undefined} ...${link}><${RowBody} tip=${h.title} title=${html`<b class="key">${h.key}</b> ${h.title}`}>${h.holdReason && html`<span class="held-note">${h.holdReason}</span>`}<${Meta} project=${project(h.projectId)?.name} automationReady=${h.automationReady} priority=${h.priority} difficulty=${h.difficulty} labels=${h.labels ?? []}><span class="row-key">${h.key}</span><//><//></a>
            ${fix && html`<span class="next-actions">${fix}</span>`}
          <//>`;
        })}
      </div>`)}
      ${heldPage.more}`}
    ${children?.(held.length)}
  <//>`;
}
// What Forge would start next, in order, then the tickets only the owner starts, from projects left out of automatic work.
// `order` sorts the ready and held tickets; the scheduler's order is the default.
export function UpNext({ limit = 5, filters, query = "", start, order = "queue" }) {
  const q = needSection("upNext").value, shared = { limit, filters, query, start, order };
  return html`<${QueueRows} ...${shared} id="queue.next" title="Up next" list=${q}>
      ${(held) => q && html`<p class="hint">Queue read <${RelativeTime} at=${q.at} />${limit !== Infinity && held ? `. ${held} held back` : ""}.</p>`}
    <//>
    <${QueueRows} ...${shared} optional id="queue.manual" title="Manual only" hint="These projects are left out of automatic work. Each ticket starts only when you run it." list=${q?.manual} />`;
}

// Stops one open run once the owner confirms. A `row` names its run, and its menu on a phone spells the action out.
export const StopRunButton = ({ job, row }) => html`<${Button} variant="danger" size="sm" icon="circleSlash" class=${row && "btn-icon next-run"} label=${row ? `Stop run ${job.label}` : "Stop run"} disabled=${busy.value}
  onClick=${() => confirmAction({ title: `Stop ${job.label}?`, message: `${runtimeShortName()} ends the run; the worktree and any open PR stay as they are.`, label: "Stop run" }, () => actions.stopJob(job.id))}>${row && html`<span class="next-action-label">Stop run</span>`}<//>`;

export function runActions(job) {
  const ticket = ticketLink(config.value, job), prs = (job.prUrls || []).map(safeLink).filter(Boolean);
  return (ticket || prs.length > 0 || job.threadId || isOpen(job)) && html`${ticket && html`<a class="btn btn-sm btn-icon next-run" href=${ticket} target="_blank" rel="noopener noreferrer" aria-label=${`Open ticket ${job.label}`} title=${`Open ticket ${job.label}`}><${Icon} name="tag" /><span class="next-action-label">Open ticket</span></a>`}
      ${prs.map(href => html`<a key=${href} class="btn btn-sm btn-icon next-run" href=${href} target="_blank" rel="noopener noreferrer" aria-label=${prLabel(href)} title=${prLabel(href)}><${Icon} name="pullRequest" /><span class="next-action-label">${prLabel(href)}</span></a>`)}
      ${job.threadId && html`<a class="btn btn-sm btn-icon next-run" href=${threadLink(job)} aria-label=${`Open ${job.label} in ${runtimeName()}`} title=${`Open ${job.label} in ${runtimeName()}`}><${Icon} name="commentDiscussion" /><span class="next-action-label">Open session</span></a>`}
      ${isOpen(job) && html`<${StopRunButton} job=${job} row />`}`;
}

// One run. Shared by Runs, upstream reviews and CI repairs.
// `selected` is set by the Runs list: true marks the row as the run shown beside it, and either value keeps the click in place.
export function RunRow({ job, showProject = true, selected }) {
  const c = config.value,
    project = projectOf(c, job),
    waiting = job.state === "waiting",
    active = isActive(job),
    // Every way of opening the run from the row behaves alike: in place from the Runs list, a page change elsewhere.
    open = selected === undefined ? follow : followRun;
  // Short on the row, spelled out on hover.
  const timing = (now) => active
    ? [`${duration(job.createdAt, now)} · ${ago(job.lastExecutionAt ?? job.createdAt, now)}`, `Running for ${duration(job.createdAt, now)}; last activity ${ago(job.lastExecutionAt ?? job.createdAt, now)}`]
    : waiting
      ? [`for ${duration(job.lastExecutionAt ?? job.createdAt, now)}`, `Waiting for you since ${ago(job.lastExecutionAt ?? job.createdAt, now)}`]
      : job.completedAt
        ? [`${ago(job.completedAt, now)} · ${duration(job.createdAt, job.completedAt)}`, `Finished ${ago(job.completedAt, now)} after ${duration(job.createdAt, job.completedAt)}`]
        : job.dismissedAt
          ? [`${ago(job.dismissedAt, now)} · ${duration(job.createdAt, job.dismissedAt)}`, `Settled ${ago(job.dismissedAt, now)} after ${duration(job.createdAt, job.dismissedAt)}`]
          : [ago(job.createdAt, now), `Started ${ago(job.createdAt, now)}`];
  // Settling in T3 is the ordinary way a run ends, so only an unusual reason is worth a line.
  const note = waiting ? waitingReason(job) : job.state === "dismissed" && !/^Dismissed by settling/.test(job.reason ?? "") ? job.reason : "";
  return html`<${TicketRow} ticket=${{ ...job, id: job.taskId, key: job.label, title: runTitle(job) }} project=${project} plain
    openLabel="Open run" link=${{ href: `/runs/${job.id}`, onClick: open, "aria-current": selected ? "true" : undefined }}
    mark=${html`<${Mark} tone=${toneOf(job.state) || (active ? "on" : "")} label=${stateLabel(job.state)} />`}
    meta=${{ project: showProject ? project?.name : undefined, difficulty: job.difficulty, kind: RUN_KINDS[job.kind]?.[0], model: html`<span title=${`Model: ${providerName(providerOf(job))} ${modelName(c, job)}`}><${Icon} name=${providerIcon(providerOf(job))} label=${providerName(providerOf(job))} /> ${modelName(c, job)}</span>` }}
    badge=${html`<${Tag} state=${job.state} title=${note || stateLabel(job.state)} />`}
    secondaryActions=${runActions(job)}>
    <${RelativeTime} class="muted" text=${(now) => timing(now)[0]} title=${(now) => timing(now)[1]} />
    ${note && html`<span class="tone-attention meta-note">${note}</span>`}
  <//>`;
}

// Expand by a page on Runs, or show the whole group when no page size is given.
export function RunList({ list, title, count, aside, selected, limit = Infinity, pageSize, onMore }) {
  return html`<${Section} class="list" title=${title} count=${count} aside=${aside}>
    ${list.slice(0, limit).map((j) => html`<${RunRow} key=${j.id} job=${j} selected=${selected === undefined ? undefined : j.id === selected} />`)}
    ${showMore(list.length, limit, pageSize, onMore)}
  <//>`;
}

export function RunGroup({ title, list, limit = 8, empty, children }) {
  const [all, setAll] = useState(false);
  return html`<${Section} title=${list.length ? null : title} count=${list.length || null} aside=${list.length ? null : children}>
    ${list.length ? html`<${RunList} list=${list} limit=${all ? Infinity : limit} onMore=${() => setAll(true)} title=${title} count=${list.length} aside=${children} />` : empty && html`<${Empty}>${empty}<//>`}
  <//>`;
}
