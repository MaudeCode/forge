// Pieces shared by the pages that list runs and tickets: provider meters, the start bar, requests, rows.
import { html, signal, useEffect, useLayoutEffect, useRef, useState } from "../lib/h.js";
import { config, statusSection, needSection, live, busy, jobs, launchOperations, quotaFor, actions, startRun, pendingRun, retryRequest, showBlockedChoice, sessionOverrides, setSessionOverrides, sessionProvider, setSessionProvider, sessionModel, setSessionModel, knownDriver, providers, catalog, runtimeName, runtimeShortName } from "../lib/store.js";
import { useViewState, follow, followRun, ticketClick, ticketPanel } from "../lib/router.js";
import { confirmAction } from "../lib/confirmation.js";
import {
  ago,
  until,
  duration,
  PROVIDERS,
  WINDOW_NAMES,
  waitingReason,
  streamReason,
  holdNote,
  runTitle,
  ticketRefusal,
  planHold,
  planLaunchBlock,
  QUOTA_HOLDS,
  providerOf,
  providerName,
  providerIcon,
  isActive,
  stateLabel,
  toneOf,
  ticketLink,
  ticketKey,
  parseTicketInput,
  safeLink,
  prLabel,
  threadLink,
  modelName,
  modelStatus,
  projectOf,
  matchesRunFilters,
  queueTickets,
  queueHeld,
  heldRows,
  hasRunFilters,
  isOpen,
  OVERRIDES,
  overrideText,
  operationText,
  RUN_KINDS,
  ORDERS,
  orderBy,
} from "../lib/format.js";
import { Button, Check, Page, Select, Segmented, Chips, Meter, Icon, Tag, Mark, Empty, Meta, RowBody, Section, More, Popover, Switch, RelativeTime } from "../ui/index.js";

// UI confirmation belongs before enqueueing. Keep the store's replay and idempotency
// boundary unchanged. A selection is one decision, even if it starts several tickets.
// `held` ({ holdReason, automationReady }) is what keeps the one ticket back: its dialog asks for the answer that clears it.
const drafts = new Map(); // answers typed, by ticket and hold, so a cancelled or refused one is still there
export function requestStart(input, origin, accepted, tickets, held) {
  const { overrideLimits: limits, provider, model } = input;
  const preset = config.value.models.find(m => m.id === model);
  const submit = (extra) => {
    const inputs = tickets
      ? tickets.filter(t => !startHold(t) && !t.unavailable).map(t => ({ ...input, ticket: t.key }))
      : [{ ...input, ...extra }];
    const ids = inputs.map(item => startRun(item, origin));
    if (ids.some(Boolean)) accepted?.();
  };
  const all = limits === true || OVERRIDES.every(([id]) => Array.isArray(limits) && limits.includes(id));
  if (!all && !held) return submit();
  const target = tickets ? tickets.map(t => t.key).join(", ") : input.ticket || input.upstream || (input.epic ? "the Epic" : "the next eligible ticket");
  const message = all && `Start ${target}${preset ? " on " + preset.name : provider ? " on " + providerName(provider) : ""} without idle, quota reserve, label or provider limits. This includes providers set to Off.`;
  if (!held) return confirmAction({ title: "Override all limits?", label: "Override and start", message }, () => submit());
  const { holdReason = null, automationReady = false } = held, draft = `${input.ticket}\n${holdReason}`;
  confirmAction({ title: holdReason ? `Answer the hold on ${input.ticket}` : `Enable agent work on ${input.ticket}`, label: "Answer and run", message, quote: holdReason, choice: drafts.get(draft) ?? "",
    input: { label: holdReason ? "Answer" : "Answer (optional)", required: !!holdReason, maxLength: 4000, hint: "Saved as a comment on the ticket. Leave out passwords and keys.", onInput: (text) => drafts.set(draft, text) } },
  (text) => submit({ answer: { text: text.trim(), holdReason, automationReady: !!automationReady } }));
}

// The switch of a section with its own pause (queued runs, inbox triage, upstream reviews, CI repairs), for its page's actions.
export const SectionSwitch = ({ kind, label, on, off }) => html`<label class="automation"><${Switch} label=${label} checked=${live.value[kind]} disabled=${busy.value} onChange=${() => actions.toggle(kind)} /><b>${live.value[kind] ? on : off}</b></label>`;


export function Machine({ provider }) {
  const stream = (statusSection("streams").value || []).find((s) => s.driver === provider.driver) || {};
  const active = jobs.value.filter((j) => providerOf(j) === provider.driver && isActive(j)).length;
  const limit = live.value.concurrency?.[provider.concurrency] ?? 1;
  const quota = quotaFor(provider.driver);
  const windows = (quota?.windows || []).map((w) => ({ label: WINDOW_NAMES[w.name] || w.name, value: w.remaining, marker: w.reserved, reset: w.resetsAt }));
  const fable = quota?.factoryRouting?.fableRemainingPercent;
  if (fable != null) windows.push({ label: "Fable", value: fable, marker: config.value.quota?.claude?.fable?.minRemainingPercent });
  const reason = !live.value.enabled && !active ? "paused" : streamReason(stream.reason);
  // Held back by its allowance: say so beside the name and offer the one way past it.
  const held = live.value.enabled && QUOTA_HOLDS.includes(stream.reason);
  const anyway = { model: "auto", provider: provider.driver, overrideLimits: true };
  const models = (stream.models || []).flatMap((entry) => {
    const preset = config.value.models.find((m) => m.id === entry.id);
    return preset ? [{ id: preset.id, name: preset.name, ...modelStatus(preset, quota, entry.reason) }] : [];
  });
  return html`<section class="machine ready">
    <header>
      <h2><${Icon} name=${providerIcon(provider.driver)} /> ${provider.name} <span class="load" title="Running now of the automatic limit"><span class="pips" aria-hidden="true">${Array.from({ length: Math.min(limit || 0, 12) }, (_, i) => html`<i class=${i < active ? "on" : ""}></i>`)}</span><b>${active}</b>${limit ? ` of ${limit}` : ""} ${limit === 1 ? "slot" : "slots"}</span></h2>
      <span class=${`reason${held ? " tone-attention" : ""}`}>${reason}${quota?.capturedAt && html`<${RelativeTime} class="muted" text=${(now) => ` · ${ago(quota.capturedAt, now)}`} title=${(now) => `Allowance read ${ago(quota.capturedAt, now)}`} />`}</span>
      ${held && html`<${Button} size="sm" icon="play" label=${`Start the next eligible ticket on ${provider.name} anyway, overriding its limits`} disabled=${busy.value} onClick=${() => requestStart(anyway)} />`}
    </header>
    ${windows.length
      ? windows.map((w) => html`<${Meter} key=${w.label} label=${w.label} value=${w.value} marker=${w.marker} note=${w.reset ? html`<${RelativeTime} at=${w.reset} form="in" title=${(now) => `Resets ${until(w.reset, now)}`} />` : ""} />`)
      : html`<p class="muted small">${stream.quotaError ? `Allowance unavailable: ${stream.quotaError}` : "No allowance reading yet."}</p>`}
    ${models.length > 0 &&
    html`<p class="model-reasons">
      ${models.map((m) => html`<span key=${m.id}><b>${m.name}</b>${m.next && html`<${Tag} tone="on" title="The next automatic run uses this model">next<//>`} ${m.text}</span>`)}
    </p>`}
  </section>`;
}

// What a request starts. An Epic request carries only its ID, so its name comes from the current status.
export const requestName = ({ upstream, ticket, epic, reconcile }) => {
  if (reconcile) return `Investigate ${ticket}`;
  if (!epic) return upstream || ticket;
  const known = [...(needSection("epics").value ?? []), ...(statusSection("plans").value ?? []).flatMap(p => p.epic ?? [])].find(e => e.id === epic);
  return `Epic ${known?.title ?? epic}`;
};

function Operation({ op }) {
  return html`<div class=${`operation ${op.state}`} role="status">
    ${op.state === "running" && html`<i class="spinner"></i>`}
    <span><b class="key">${requestName(op.input) || "Next eligible ticket"}</b> · ${op.input.provider ? providerName(op.input.provider) : op.input.model} · ${overrideText(op.input.overrideLimits)}<br />${operationText(op)}${op.state === "uncertain" && html` <span class="muted">This request will not be resent automatically.</span>`}</span>
    <${OperationActions} op=${op} />
  </div>`;
}

// What can be done with a request that ended without starting. The request row and the notification area share these.
export function OperationActions({ op }) {
  const d = op.result?.data, held = ticketRefusal(op);
  return html`${held && html`<${Investigate} held=${held} onStart=${() => actions.dismissOperation(op.id)} />`}
    ${!op.choiceHandled && d?.reason === "blocked-ticket-plan-required" && html`<${Button} size="sm" icon="checklist" label="Choose how to run it" onClick=${() => showBlockedChoice(op.id)} />`}
    ${op.notReceived && html`<${Button} size="sm" icon="sync" label="Retry saved request" onClick=${() => retryRequest(op.id)} />`}
    ${!["queued", "running"].includes(op.state) && html`<${Button} variant="ghost" size="sm" icon="x" label=${`Dismiss ${requestName(op.input) || "request"}`} onClick=${() => actions.dismissOperation(op.id)} />`}`;
}

export const modelOptions = () => [["auto", "Auto"], ...config.value.models.map((m) => [m.id, m.name])];

// Start bar: project key, dash, ticket number; model; override; start. An empty number means the next eligible ticket.
export function Composer({ initialTicket } = {}) {
  const linked = initialTicket !== undefined;
  // Every configured project: automatic work off does not stop a named start.
  const keys = [...new Set(config.value.projects.filter((p) => p.key).map((p) => p.key))];
  const [linkKey = "", linkNumber = ""] = (ticketKey(initialTicket ?? "") || "").split("-");
  // The project, model and overrides are kept between starts and restarts; a launch link names its own project.
  const [lastProject, setProject] = useViewState("start.project", linkKey || keys[0] || "", { restore: !linked });
  const project = linked || keys.includes(lastProject) ? lastProject : keys[0] || "";
  const [number, setNumber] = useState(linkNumber);
  const [savedModel, setModel] = useViewState("start.model", "auto");
  const model = modelOptions().some(([id]) => id === savedModel) ? savedModel : "auto";
  const [savedOverrides, setOverrides] = useViewState("start.overrides", OVERRIDES.map(([v]) => v));
  const overrides = Array.isArray(savedOverrides) ? savedOverrides.filter(v => OVERRIDES.some(([id]) => id === v)) : OVERRIDES.map(([v]) => v);
  const ticket = number.trim() ? `${project}-${number.trim()}` : "";
  const key = ticketKey(ticket);
  // A bad launch link starts invalid, but picking a project and typing a number repairs it.
  const invalid = linked && !key;
  const pending = pendingRun(ticket);
  const submit = (e) => {
    e.preventDefault();
    if (invalid || pending) return;
    requestStart({ ticket: key, model, overrideLimits: overrides.length === OVERRIDES.length || overrides }, undefined, () => { if (!linked) setNumber(""); });
  };
  const options = [...new Set([project, ...keys].filter(Boolean))].map((k) => [k, k]);
  return html`${invalid && html`<p class="alert" role="alert">Invalid ticket link. Enter a ticket key to continue.</p>`}<form class="composer" onSubmit=${submit}>
    <${Select} class="ticket-project" label="Ticket project" value=${project} onChange=${setProject} options=${options} />
    <input class="mono ticket-number" value=${number} onInput=${(e) => { const parsed = parseTicketInput(e.target.value, keys); if (parsed.project) setProject(parsed.project); setNumber(e.target.value = parsed.number); }} placeholder=${linked ? "number" : "next eligible"} required=${linked} inputmode="numeric" aria-label="Ticket number" title=${number ? `Ticket ${project}-${number}` : "Leave empty to start the next eligible ticket"} />
    <${Select} label="Model" value=${model} onChange=${setModel} options=${modelOptions()} />
    <${Select} multiple class="overrides" placeholder="Respect limits" label="Override limits" value=${overrides} onChange=${setOverrides} options=${OVERRIDES} summary=${(names) => names.length === OVERRIDES.length ? "Override all" : `Override ${names.length} of ${OVERRIDES.length}`} />
    <${Button} variant="primary" type="submit" icon="play" label=${key ? `Start ${key}` : "Start next eligible ticket"} disabled=${invalid || pending} />
  </form>`;
}

export function Operations({ list = launchOperations.value } = {}) {
  return list.map((op) => html`<${Operation} key=${op.id} op=${op} />`);
}

// A chain's or an Epic's tickets: each one's state, what it waits for, and why it will not start. `plan.state` is
// missing on an Epic that has not started; `show` narrows the rows without changing what they wait for.
export function PlanRows({ plan, show = () => true }) {
  const all = plan.target ? [...plan.tickets, plan.target] : plan.tickets, byId = new Map(all.map((t) => [t.id, t]));
  const dismissedIds = new Set(plan.dismissed ?? []);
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
    return html`<a class="chain-row" data-anchor=${t.key} aria-current=${ticketPanel.value === t.key ? "true" : undefined} key=${t.id} href=${ticketLink(config.value, { taskId: t.id, projectId: t.projectId })} target="_blank" rel="noopener noreferrer" onClick=${ticketClick(ticketKey(t.key))}>
      <${Mark} tone=${label ? tone : ""} label=${label || "Queued"} /><${RowBody} title=${html`<b class="key">${t.key}</b> ${t.title}`}>${html`<${Meta} automationReady=${t.automationReady} model=${plan.queued ? planProviderBadge(plan) : undefined}><span class="row-key">${t.key}</span>${label && html`<${Tag} tone=${tone}>${label}<//>`}${detail && html`<span class="meta-detail" title=${full || undefined}>${detail}</span>`}<//>`}<//>
    <//>${(blocked || waiting) && html`<span class=${`chain-fix${blocked && t.runnable !== false ? " multi" : ""}`} key=${`${t.id}-fix`}>${blocked
      ? html`${t.runnable !== false && html`<${Investigate} held=${{ ...blocked, key: t.key, id: t.id }} />`}<${DismissPlanTicket} planIds=${[plan.id]} ticket=${t} class="next-run" />`
      : html`<${Button} size="sm" icon="play" class="next-run" label=${`Start ${t.key} now: every limit overridden`} disabled=${busy.value || pendingRun(t.key)} onClick=${() => startNow(t)} />`}</span>`}`;
  });
}
export const planProgress = (plan) => {
  const all = plan.target ? [...plan.tickets, plan.target] : plan.tickets;
  const done = all.filter((t) => t.done).length;
  const dismissed = all.filter((t) => !t.done && plan.dismissed?.includes(t.id)).length;
  return `${done} of ${all.length} done${dismissed ? ` · ${dismissed} dismissed` : ""}`;
};
export const CancelPlan = ({ plan, title, label, icon = "x", class: extra, danger }) => html`<${Button} variant=${danger ? "danger" : "ghost"} size="sm" icon=${icon} label=${label} class=${`btn-icon ${extra ?? ""}`} disabled=${busy.value} onClick=${() => confirmAction({ title, message: "Tickets already running finish on their own.", label }, () => actions.cancelPlan(plan.id))}><span class="next-action-label">${label}</span><//>`;
export const DismissPlanTicket = ({ planIds, ticket, class: extra }) => {
  const ids = [...new Set(Array.isArray(planIds) ? planIds : [planIds])].filter(Boolean);
  if (!ids.length || !ticket?.id) return null;
  const key = ticket.key || "ticket", multi = ids.length > 1;
  const label = multi ? `Dismiss ${key} from active plans` : `Dismiss ${key} from plan`;
  return html`<${Button} variant="ghost" size="sm" icon="x" label=${label} class=${`dismiss-plan-ticket ${extra ?? ""}`} disabled=${busy.value}
    onClick=${() => confirmAction({
      title: multi ? `Dismiss ${key} from ${ids.length} active plans?` : `Dismiss ${key} from this plan?`,
      message: "The plan skips this ticket and stops waiting on it. Kanvil is unchanged.",
      label: "Dismiss",
    }, () => actions.dismissPlanTicket(ids, ticket.id, key))} />`;
};

// The bar that opens a ticket's or an Epic's panel, under its head: where it stands in Forge, in a mark and a few
// words, and what can be done about it. It stays at the panel's top while the text under it scrolls.
export const PanelBar = ({ tone, progress, label, detail, children }) => html`<div class="panel-bar">
  <span class="panel-standing">${label && html`<${Mark} tone=${tone} progress=${progress} label=${label} /><b>${label}</b>${detail && html`<span>${detail}</span>`}`}</span>
  <span class="panel-actions">${children}</span>
</div>`;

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
    <${Popover} class="next-menu" open=${open} onClose=${() => setOpen(false)} anchor=${button} label=${label} width=${220}>
      <div onClick=${() => setOpen(false)}>${children}</div>
    <//>`;
}

// A ticket that already has an open run or is the target of an active chain.
// Held queue rows carry a key without a tracker ID.
const sameTicket = (t) => { const key = ticketKey(t.key); return (id, otherKey) => (t.id && id === t.id) || (key && ticketKey(otherKey) === key); };
const openJob = (t) => { const matches = sameTicket(t); return jobs.value.some(j => matches(j.taskId, j.ticketKey) && isOpen(j)); };
export const openRun = (t) => { const matches = sameTicket(t); return openJob(t) || (statusSection("plans").value ?? []).some(p => p.state === "active" && p.target && matches(p.target.id, p.target.key)); };

// Why a ticket cannot be started from here right now, or null when it can.
export function startHold(t) {
  if (pendingRun(t.key)) return "A request for this ticket is already pending.";
  if (openRun(t)) return "This ticket already has an open run or active chain.";
  return null;
}

// One ticket in a list: key and title linking to the tracker, its facets, and the actions beside it.
// The queue, session and triage lists share this row; Start stays visible and secondary actions use a mobile popover.
// `badge`, such as a triage outcome, leads the facet line, so the row stays as tall as any other.
// A `plain` row is not a startable ticket, so it has no difficulty to warn about. `toggle` makes the row's body a
// disclosure button instead of a link; `expanded` is left unset when there is nothing to open.
// With a `link` as well, the chevron alone is the disclosure and the body stays the link.
// `mark` leads the row with its state at a glance.
export function TicketRow({ ticket: t, project, children, actions, secondaryActions, menu = false, selection, badge, plain, link, meta, toggle, mark }) {
  const c = config.value;
  const label = `More actions for ${t.key ?? (typeof t.title === "string" ? t.title : t.name ?? "")}`.trim();
  // A ticket or an inbox report opens in Forge's own panel; a modified or middle click keeps the link's tracker tab.
  const key = ticketKey(t.key ?? ""), panel = ticketClick(key);
  const body = html`<${RowBody} tip=${typeof t.title === "string" ? t.title : undefined} title=${t.key ? html`<b class="key">${t.key}</b> ${t.title}` : t.title}>
    <${Meta} project=${project?.name ?? t.project ?? t.projectId} automationReady=${t.automationReady} priority=${t.priority} difficulty=${plain ? undefined : t.difficulty || false} labels=${t.labels ?? []} highlight=${(project?.priorityLabels ?? []).flat()} ...${meta}>${t.key && html`<span class="row-key">${t.key}</span>`}${badge}${children}<//>
  <//>`;
  return html`<div class="next" onTouchStart=${actions || secondaryActions ? swipeActions : undefined} key=${t.id} data-anchor=${link?.href ?? t.key ?? t.id}>
    ${selection}
    ${toggle && link
      ? html`<button type="button" class="next-toggle next-chevron" aria-label=${toggle.label} title=${toggle.label} aria-expanded=${toggle.expanded} disabled=${toggle.disabled} onClick=${toggle.onClick}><${Icon} name="chevronRight" /></button>${mark}<a class="next-ticket next-wrap" ...${link}>${body}</a>`
      : toggle
      ? html`<button type="button" class="next-ticket next-toggle next-wrap" aria-expanded=${toggle.expanded} disabled=${toggle.disabled} onClick=${toggle.onClick}><${Icon} name="chevronRight" />${body}</button>`
      : html`${mark}<a class="next-ticket" ...${link ?? { href: ticketLink(c, { taskId: t.id, projectId: t.projectId }), target: "_blank", rel: "noopener noreferrer", "aria-current": key && ticketPanel.value === key ? "true" : undefined, onClick: panel }}>${body}</a>`}
    ${(actions || secondaryActions) && html`<div class="next-actions">${actions}
      ${secondaryActions && html`<${RowActions} label=${label} menu=${menu}>${secondaryActions}<//>`}
    </div>`}
  </div>`;
}

// Shared provider picker choices and plan provider display, used by Start options and Your queue.
export const PROVIDER_OPTIONS = [["auto", "Auto"], ...PROVIDERS.map(p => [p.driver, p.name])];
export const PROVIDER_ICONS = Object.fromEntries([["auto", "zap"], ...PROVIDERS.map(p => [p.driver, providerIcon(p.driver)])]);
export const planModel = (plan) => plan.provider ? providerName(plan.provider) : plan.model === "auto" ? "Auto" : config.value.models.find((m) => m.id === plan.model)?.name ?? plan.model;
export const planProviderIcon = (plan) => {
  if (plan.provider) return providerIcon(plan.provider);
  if (plan.model && plan.model !== "auto") {
    const preset = config.value.models.find((m) => m.id === plan.model);
    const driver = preset && knownDriver(preset.model.instanceId);
    if (driver) return providerIcon(driver);
  }
  return "zap";
};
export const planProviderBadge = (plan) => {
  const name = planModel(plan);
  return html`<span title=${`Provider: ${name}`}><${Icon} name=${planProviderIcon(plan)} /> ${name}</span>`;
};

// Manual starts share independent provider, model and limit override choices.
// Ticket lists share the choice. A model is one of the chosen provider's presets; a named preset carries its own provider,
// so a preset on an instance T3's catalog has not named yet is offered under no provider.
export const providerModels = (provider) => !provider || provider === "auto" ? [] : config.value.models.filter(m => knownDriver(m.model.instanceId) === provider);
export const startModel = (provider, model) => providerModels(provider).some(m => m.id === model) ? model : "auto";
export function planChoice(plan) {
  if (!plan) return { provider: "auto", model: "auto" };
  if (plan.model && plan.model !== "auto") {
    const preset = config.value.models.find((m) => m.id === plan.model);
    return { provider: (preset && knownDriver(preset.model.instanceId)) ?? "", model: plan.model };
  }
  return { provider: plan.provider ?? "auto", model: "auto" };
}
export function ProviderModelFields({ provider, model, onProvider, onModel, providerField, providerLabel = "Provider", modelLabel = "Model", named = true, disabled = false }) {
  const models = providerModels(provider), selected = startModel(provider, model);
  // A preset on a custom instance needs T3's catalog to find its provider. A failed read leaves those presets unoffered.
  const custom = config.value.models.some(m => !knownDriver(m.model.instanceId));
  useEffect(() => { if (provider !== "auto" && custom && !providers.value.length) catalog().catch(() => {}); }, [provider, custom]);
  return html`
    <div class="field">${providerField && html`<span class="field-label">${providerField}</span>`}
      <${Segmented} icons=${PROVIDER_ICONS} named=${named} label=${providerLabel} value=${provider} disabled=${disabled} onChange=${onProvider} options=${PROVIDER_OPTIONS} /></div>
    ${models.length > 0 && html`<div class="field"><span class="field-label">Model</span><${Select} label=${modelLabel} value=${selected} disabled=${disabled} onChange=${onModel} options=${[["auto", "Auto"], ...models.map(m => [m.id, m.name])]} /></div>`}
  `;
}
export const startOptions = () => {
  const provider = sessionProvider.value === "auto" ? undefined : sessionProvider.value;
  const model = startModel(sessionProvider.value, sessionModel.value);
  return { model, ...(provider && model === "auto" ? { provider } : {}), overrideLimits: sessionOverrides.value };
};
const startSummary = (provider, model) => provider === "auto" ? "Auto" : providerName(provider) + (model === "auto" ? "" : " · " + config.value.models.find(m => m.id === model).name);
// The limits a manual start overrides, as chips. `limits` narrows them to the ones the caller's actions use;
// `value` may be `true`, which is every limit.
export function OverrideChips({ value, onChange, limits, disabled }) {
  const shown = OVERRIDES.filter(([key]) => !limits || limits.includes(key)), keys = shown.map(([key]) => key);
  const all = OVERRIDES.map(([key]) => key).filter((key) => value === true || value?.includes(key));
  return html`<${Chips} label="Override limits" disabled=${disabled} value=${all.filter((key) => keys.includes(key))} onChange=${(next) => onChange([...all.filter((key) => !keys.includes(key)), ...next])} options=${shown.map(([key, name, icon]) => [key, html`<${Icon} name=${icon} /> ${name}`, `Override ${name.toLowerCase()}${key === "providers" ? ", including providers set to Off" : ""}`])} />`;
}
// All Queue views have the same heading, view switch and start controls. Use the
// width of the list beside an open ticket, not the width of the whole display. The queue's switch leads every
// view's page controls, so a hold can be seen and released from any view.
export function QueuePage({ tools, children, ...props }) {
  const frame = useRef();
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    // Docking changes the observed height. Measure once before paint and keep later
    // layout writes outside ResizeObserver delivery, as in SaveBar.
    const element = frame.current;
    const measure = () => setWide(element.clientWidth > 1060);
    let pending;
    measure();
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(measure);
    });
    observer.observe(element);
    return () => { observer.disconnect(); cancelAnimationFrame(pending); };
  }, []);
  const up = statusSection("upNext").value;
  const queued = (statusSection("plans").value ?? []).filter(p => p.state === "active");
  const summary = up && html`<span class="queue-summary">
    <span><b>${queued.length}</b> queued</span>
    <span><b>${queueTickets(up).filter(t => !startHold(t)).length}</b> ready</span>
    <span><b>${queueHeld(up).filter(t => !startHold(t)).length}</b> held</span>
  </span>`;
  const { onAt, offAt } = live.value.schedule;
  const queueSwitch = html`<${SectionSwitch} kind="queue" label="Queued runs" on=${offAt ? html`Holds <${RelativeTime} at=${offAt} form="in" />` : "Queue on"} off=${onAt ? html`Starts <${RelativeTime} at=${onAt} form="in" />` : "Queue held"} />`;
  return html`<div ref=${frame}>
    <${Page} ...${props} title="Queue" pinned lead=${summary} actions=${queueSwitch} tools=${html`${tools}${!wide && html`<${StartOptions} />`}`}>
      <div class=${wide ? "queue-columns" : "queue-body"}>
        <div class="queue-list">${children}</div>
        ${wide && html`<aside><h2>Start options</h2><${StartOptions} dock /></aside>`}
      </div>
    <//>
  </div>`;
}

// What a manual start uses: a panel under one icon button, counting the overridden limits, or `dock`ed open beside the
// list. The page keeps the button in the app too, where the native rail has the filter and selection.
export function StartOptions({ limits, dock = false } = {}) {
  const anchor = useRef(), [open, setOpen] = useState(false);
  const provider = sessionProvider.value, model = startModel(provider, sessionModel.value), overrides = sessionOverrides.value.length;
  if (limits) return html`<${OverrideChips} value=${sessionOverrides.value} onChange=${setSessionOverrides} limits=${limits} />`;
  const summary = `${startSummary(provider, model)}, ${overrideText(sessionOverrides.value).toLowerCase()}`;
  const fields = html`
      <${ProviderModelFields} provider=${provider} model=${model} onProvider=${setSessionProvider} onModel=${setSessionModel} providerField="Start on" providerLabel="Start provider" modelLabel="Start model" named=${dock} />
      <div class="field"><span class="field-label">Override limits</span><${OverrideChips} value=${sessionOverrides.value} onChange=${setSessionOverrides} /></div>
  `;
  if (dock) return fields;
  return html`<span ref=${anchor} class="start-options"><${Button} size="sm" icon=${provider === "auto" ? "zap" : providerIcon(provider)} label=${`Start options: ${summary}`} aria-expanded=${open} onClick=${() => setOpen(!open)}>${overrides || null}<//></span>
    <${Popover} mounted class="start-options-panel" open=${open} onClose=${() => setOpen(false)} anchor=${anchor} label="Start options" width=${320}>
      ${fields}
    <//>`;
}

// A list's sort, from `ORDERS`; newest or oldest first unless `options` names others. It sits in the list's filter panel, named `label`.
export const orderOptions = (ids = ["newest", "oldest"]) => ids.map((id) => [id, ORDERS[id][0]]);
export const OrderChoice = ({ label, value, onChange, disabled, options }) => html`<${Segmented} named label=${label} value=${value} onChange=${onChange} disabled=${disabled} icons=${Object.fromEntries(Object.entries(ORDERS).map(([id, [, icon]]) => [id, icon]))} options=${orderOptions(options)} />`;

// Icon-only start of one ticket through the ordinary checks; `hold` names why it is disabled, `origin` the page that started it.
// A named start that passes every limit, for a ticket its queue, chain or Epic keeps waiting; the page's start options apply.
export const forceStart = (key) => requestStart({ ticket: key, ...startOptions(), overrideLimits: true });
export const runNow = (t, hold, origin, { overrideLimits = true, provider, model = "auto", held } = {}) => !startHold(t) && !hold ? requestStart({ ticket: t.key, model, overrideLimits, ...(provider ? { provider } : {}) }, origin, undefined, undefined, held) : null;
// What an answer has to clear on a ticket, or undefined when nothing it can clear holds it.
export const answerable = (t) => t.holdReason || t.automationReady === false ? { holdReason: t.holdReason || null, automationReady: !!t.automationReady } : undefined;
export const answerTitle = (held) => held.holdReason ? "Answer the hold and run" : "Enable agent work and run";
export function runSelected(tickets, origin, { overrideLimits, provider, model = "auto" }, accepted) {
  requestStart({ model, provider, overrideLimits }, origin, accepted, tickets);
}
export const RunNow = ({ ticket: t, hold, origin, overrideLimits = true, provider, model, held }) => html`<${Button} size="sm" icon class="next-run" aria-label=${`Run ${t.key} now`} disabled=${!!hold}
  title=${hold ?? (held ? answerTitle(held) : `${overrideText(overrideLimits)} and start this ticket now.`)}
  onClick=${() => runNow(t, hold, origin, { overrideLimits, provider, model, held })}><${Icon} name="play" /><//>`;

// A ticket refused by the scheduler can be investigated in a new T3 run after confirmation.
// An icon button named by its tooltip, offered wherever the hold is stated. `quiet` is for a list of several, where one
// accent button per row would shout. `onStart` runs once the request is on its way.
export const Investigate = ({ held: h, quiet, onStart }) => html`<${Button} size="sm" variant=${quiet ? undefined : "primary"} icon="search" class="investigate next-run" label=${`Investigate and fix in ${runtimeShortName()}`} disabled=${!!pendingRun(h.key) || openJob(h)}
  onClick=${() => confirmAction({ title: `Investigate ${h.key} in ${runtimeShortName()}?`, message: h.conflict === "artifacts"
    ? `A Forge run in a new ${runtimeShortName()} thread closes the ticket if its work already merged, delivers unmerged work, or removes clean abandoned branches, worktrees and threads so the ticket can start again. Active sessions are left alone.`
    : `A Forge run in a new ${runtimeShortName()} thread checks why the ticket cannot start and asks you if it needs a decision.`, label: "Start run" },
    () => { if (startRun({ ticket: h.key, reconcile: true, ...startOptions(), overrideLimits: true })) onStart?.(); })} />`;

// The Queue page's lists the owner closed in this browser: `queue.` names, Epic states and project IDs.
const FOLDED = "factoryEpicGroups";
const folded = signal((() => {
  try { const v = JSON.parse(globalThis.localStorage?.getItem(FOLDED) ?? "null"); return Array.isArray(v) ? v : []; } catch { return []; }
})());
// A details element also reports the open state it is drawn with, so only a change is kept.
export const foldTo = (id, open) => {
  if (folded.value.includes(id) !== open) return;
  folded.value = open ? folded.value.filter((k) => k !== id) : [...folded.value, id];
  try { globalThis.localStorage?.setItem(FOLDED, JSON.stringify(folded.value)); } catch { /* private window: the choice lasts until reload */ }
};
// One list of the Queue page. It closes and opens anywhere on its title bar, and stays as the owner left it.
export const Fold = ({ id, class: extra, children, ...section }) => html`<${Section} ...${section} collapsible class=${`fold ${extra ?? ""}`}
  open=${!folded.value.includes(id)} onToggle=${(e) => foldTo(id, e.currentTarget.open)}>${children}<//>`;

// The whole list renders a page of rows at a time: a phone should not lay out hundreds it has not scrolled to.
const UP_NEXT_PAGE = 60;
// One list of `{ tickets, held, onHold }` rows. `list` is null until the queue has been read; `optional` leaves out a list with
// no row to show. `id` keeps whether this list is closed and how far it was opened.
function QueueRows({ id, title, hint, list, optional, limit, filters, query, start, order, children }) {
  const [pages, setPages] = useViewState(`${id}.pages`, 1);
  const c = config.value,
    visible = t => !startHold(t) && matchesRunFilters(t, filters, query),
    ready = (list?.tickets ?? []).filter(t => !startHold(t)),
    tickets = ready.filter(visible).toSorted(orderBy(order)),
    held = heldRows(list).filter(visible).toSorted(orderBy(order)),
    all = limit === Infinity;
  const project = (id) => c.projects.find((p) => p.trackerProjectId === id);
  if (optional && !tickets.length && !held.length) return null;
  return html`<${Fold} id=${id} title=${title} hint=${hint} count=${list ? tickets.length : null}>
    ${!list
      ? html`<${Empty}>The queue has not been read yet.<//>`
      : tickets.length
        ? html`${tickets.slice(0, all ? pages * UP_NEXT_PAGE : limit).map((t) => html`<${TicketRow} key=${t.id} ticket=${t} project=${project(t.projectId)} actions=${html`<${RunNow} ticket=${t} hold=${startHold(t)} ...${start} />`}>
            ${t.after?.length > 0 && html`<b class="tone-attention">after ${t.after.join(", ")}</b>`}
          <//>`)}
          ${all && tickets.length > pages * UP_NEXT_PAGE && html`<${Button} variant="ghost" size="sm" onClick=${() => setPages(pages + 1)}>Show ${Math.min(UP_NEXT_PAGE, tickets.length - pages * UP_NEXT_PAGE)} more of ${tickets.length - pages * UP_NEXT_PAGE}<//>`}`
        : html`<${Empty}>${ready.length || query.trim() || hasRunFilters(filters) ? held.length ? "No ready tickets match." : "No tickets match." : "Nothing is ready to start."}<//>`}
    ${all && held.length > 0 && html`<h3 class="held-title">Held back<small>${held.length}</small></h3>
      ${Object.entries(Object.groupBy(held, (h) => h.reason)).map(([reason, list]) => html`<div class="held-group" key=${reason}>
        <p class="held-reason">${reason}<small>${list.length}</small></p>
        ${list.map((h) => html`<div class="held" key=${h.key}><a class="held-ticket" data-anchor=${h.key} aria-current=${ticketPanel.value === h.key ? "true" : undefined} href=${`?ticket=${encodeURIComponent(ticketKey(h.key))}`} onClick=${ticketClick(ticketKey(h.key))}><${RowBody} tip=${h.title} title=${html`<b class="key">${h.key}</b> ${h.title}`}>${h.holdReason && html`<span class="held-note">${h.holdReason}</span>`}<${Meta} automationReady=${h.automationReady} priority=${h.priority} difficulty=${h.difficulty} labels=${h.labels ?? []}><span class="row-key">${h.key}</span><//><//></a>${h.conflict === "artifacts" ? html`<${Investigate} held=${h} quiet />` : answerable(h) && html`<span class="next-actions"><${RunNow} ticket=${h} held=${answerable(h)} hold=${startHold(h)} ...${start} /></span>`}</div>`)}
      </div>`)}`}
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

// Selection mode for a list, by row ID. `ids` are the rows on the page that can be picked, in order: a row that leaves
// them leaves the selection. `picked` holds the chosen IDs still on the page, in that order.
export function useSelection(ids) {
  const [selecting, setSelecting] = useState(false), [selected, setSelected] = useState([]);
  const listed = JSON.stringify(ids.toSorted());
  useEffect(() => {
    const live = new Set(JSON.parse(listed));
    setSelected((previous) => previous.every((id) => live.has(id)) ? previous : previous.filter((id) => live.has(id)));
  }, [listed]);
  const picked = ids.filter((id) => selected.includes(id)), clear = () => setSelected([]);
  return {
    selecting, ids, picked, clear,
    toggleMode: () => { setSelecting(!selecting); clear(); },
    toggle: (id) => setSelected((previous) => previous.includes(id) ? previous.filter((x) => x !== id) : [...previous, id]),
    toggleAll: () => setSelected(picked.length === ids.length ? [] : ids),
  };
}
// The bar over a list in selection mode: every row at once, the count, and the bulk actions as children. `what` names the rows.
export const SelectionBar = ({ selection: { ids, picked, toggleAll }, what, disabled, children }) => html`<div class="selection-bar">
  <${Check} label="Select visible" aria-label=${`Select visible ${what}`} checked=${picked.length > 0 && picked.length === ids.length} indeterminate=${picked.length > 0 && picked.length < ids.length} disabled=${disabled} onChange=${toggleAll} />
  <span class="muted">${picked.length} selected</span>
  ${children}
</div>`;
// One row's checkbox, shown only in selection mode.
export const SelectionCheck = ({ selection: { selecting, picked, toggle }, id, name, disabled }) => selecting && html`<${Check} aria-label=${`Select ${name}`} checked=${picked.includes(id)} disabled=${disabled} onChange=${() => toggle(id)} />`;

// One run. Used on the deck, the runs page, upstream reviews and CI repairs.
// `selected` is set by the Runs list: true marks the row as the run shown beside it, and either value keeps the click in place.
export function RunRow({ job, showProject = true, selected }) {
  const c = config.value,
    project = projectOf(c, job),
    ticket = ticketLink(c, job),
    prs = (job.prUrls || []).map(safeLink).filter(Boolean),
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
    link=${{ href: `/runs/${job.id}`, onClick: open, "aria-current": selected ? "true" : undefined }}
    mark=${html`<${Mark} tone=${toneOf(job.state) || (active ? "on" : "")} label=${stateLabel(job.state)} />`}
    meta=${{ project: showProject ? project?.name : undefined, difficulty: job.difficulty, kind: RUN_KINDS[job.kind]?.[0], model: html`<span title=${`Model: ${providerName(providerOf(job))} ${modelName(c, job)}`}><${Icon} name=${providerIcon(providerOf(job))} /> ${modelName(c, job)}</span>` }}
    badge=${html`<${Tag} state=${job.state} title=${note || stateLabel(job.state)} />`}
    secondaryActions=${(ticket || prs.length > 0 || job.threadId || isOpen(job)) && html`${ticket && html`<a class="btn btn-sm btn-icon next-run" href=${ticket} target="_blank" rel="noopener noreferrer" aria-label=${`Open ticket ${job.label}`} title=${`Open ticket ${job.label}`}><${Icon} name="tag" /><span class="next-action-label">Open ticket</span></a>`}
      ${prs.map(href => html`<a key=${href} class="btn btn-sm btn-icon next-run" href=${href} target="_blank" rel="noopener noreferrer" aria-label=${prLabel(href)} title=${prLabel(href)}><${Icon} name="pullRequest" /><span class="next-action-label">${prLabel(href)}</span></a>`)}
      ${job.threadId && html`<a class="btn btn-sm btn-icon next-run" href=${threadLink(job)} aria-label=${`Open ${job.label} in ${runtimeName()}`} title=${`Open ${job.label} in ${runtimeName()}`}><${Icon} name="commentDiscussion" /><span class="next-action-label">Open session</span></a>`}
      ${isOpen(job) && html`<${StopRunButton} job=${job} row />`}`}>
    <${RelativeTime} class="muted" text=${(now) => timing(now)[0]} title=${(now) => timing(now)[1]} />
    ${note && html`<span class="tone-attention meta-note">${note}</span>`}
  <//>`;
}

// `limit` shows the first rows and one control, labelled `more`, that calls `onMore`.
export function RunList({ list, title, count, aside, selected, limit = Infinity, more, onMore }) {
  return html`<${Section} class="list" title=${title} count=${count} aside=${aside}>
    ${list.slice(0, limit).map((j) => html`<${RunRow} key=${j.id} job=${j} selected=${selected === undefined ? undefined : j.id === selected} />`)}
    ${list.length > limit && html`<${Button} variant="ghost" size="sm" onClick=${onMore}>${more}<//>`}
  <//>`;
}

export function RunGroup({ title, list, limit = 8, empty, children }) {
  const [all, setAll] = useState(false);
  return html`<${Section} title=${list.length ? null : title} count=${list.length || null} aside=${list.length ? null : children}>
    ${list.length ? html`<${RunList} list=${list} limit=${all ? Infinity : limit} more=${`Show all ${list.length}`} onMore=${() => setAll(true)} title=${title} count=${list.length} aside=${children} />` : empty && html`<${Empty}>${empty}<//>`}
  <//>`;
}
