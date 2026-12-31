import { useRef, html, useState, useEffect } from "../lib/h.js";
import { threadLink, projectOf, safeLink, ticketLink, stopOf, factoryTicket, RUN_KINDS, toneOf, stateLabel, runTitle, isOpen, STOPS, waitingReason, projectLink, providerIcon, providerOf, providerName, modelName, difficultyLabel, clockTime, duration } from "../lib/format.js";
import { useRailCommand, route, runParentHref, follow, backFromRun, openTicket } from "../lib/router.js";
import { runtimeName, jobs, journal, loadRun, config, runtimeShortName } from "../lib/store.js";
import { ProjectIcon, ActionRow, Icon, Link, Section, Tag, Facts, Page, Empty, Button, RelativeTime, Timeline } from "../ui/index.js";
import { StopRunButton } from "./Rows.js";

function ThreadAction({ job, embedded }) {
  const link = useRef();
  const name = `Open in ${runtimeName()}`;
  const inRail = useRailCommand(!embedded && route.value.page === "/runs/:id" && route.value.param === job.id,
    "thread", name, "arrow.up.forward.app", () => link.current.click());
  return html`<a ref=${link} hidden=${inRail} class="btn btn-sm btn-icon btn-primary" href=${threadLink(job)} aria-label=${name} title=${name}><${Icon} name="commentDiscussion" /></a>`;
}

// Where a finished run's time went: one stacked bar of its wall-clock buckets, the same rows as a list, then the activity counts.
// The scheduler's formatter writes the rows; the page only lays them out.
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
function TimeSection({ timing }) {
  const { activity, errors = [] } = timing;
  const swatch = (bucket) => html`<i class="time-swatch" data-bucket=${bucket.split(":")[0]} aria-hidden="true"></i>`;
  const counts = [
    ["Local tests", activity.localTests.runs ? `${plural(activity.localTests.runs, "run")}, ${activity.localTests.failures} failed` : null],
    ...activity.ci.map((check) => [`CI: ${check.check}`, `${plural(check.runs, "run")}, ${check.failures} failed`]),
    ...activity.reviews.map((review) => [`Review: ${review.reviewer}`, [plural(review.rounds, "round"), review.completed && `${review.completed} completed`, review.timedOut && `${review.timedOut} timed out`, review.rateLimited && `${review.rateLimited} rate limited`].filter(Boolean).join(", ")]),
    ["Human requests", activity.humanRequests || null],
  ];
  return html`<${Section} class="run-time" title="Time" aside=${errors.length > 0 && html`<${Tag} tone="attention" title=${errors.join("\n")}>partial<//>`}>
    <div class="time-bar" role="group" aria-label="Wall-clock time by bucket">
      ${timing.rows.map((row) => html`<i key=${row.bucket} data-bucket=${row.bucket.split(":")[0]} style=${`flex-grow:${row.ms}`} role="img" aria-label=${`${row.label}: ${row.duration}, ${row.share}`} title=${`${row.label}: ${row.duration}, ${row.share}`}></i>`)}
    </div>
    <${Facts} items=${timing.rows.map((row) => [row.label, html`${swatch(row.bucket)}${row.duration} <span class="muted">${row.share}</span>`])} />
    <${Facts} items=${counts} />
  <//>`;
}

// `embedded` is the run inside the ticket panel: its title links to the run's own page and it offers no Ticket button.
export function RunDetail({ id, embedded }) {
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState("");
  // A read answers for the run it was started for; a slower one for another run is dropped.
  const shown = useRef(id);
  if (shown.current !== id) { shown.current = id; setDetail(null); setError(""); }
  // The report is read again only when this run changes in a way it can show, or leaves the live list; progress times and other runs do not.
  const live = jobs.value.find((j) => j.id === id), change = live ? JSON.stringify([live.state, live.reason, live.prUrls, live.thread?.status, live.thread?.pending, live.thread?.pendingId]) : "";
  const lastEvent = journal.value.find(event => event.jobId === id)?.id;
  useEffect(() => {
    let active = true;
    loadRun(id).then((d) => active && shown.current === id && (d?.job ? (setError(""), setDetail(d)) : setError("Run not found")), (e) => active && shown.current === id && setError(e.message));
    return () => { active = false; };
  }, [id, change, lastEvent]);
  const parent = runParentHref();
  const label = embedded ? "Run" : parent && parent.split("?")[0] !== "/runs" ? "Back" : "Runs";
  const crumb = html`<a class="crumb" href=${embedded ? `/runs/${id}` : parent || "/runs"} onClick=${embedded ? follow : backFromRun}>${label}</a>`;
  if (error) return html`<${Page} narrow title=${html`${crumb} Run`} lead=${error} />`;
  if (!detail || detail.job.id !== id) return html`<${Page} narrow><${Empty}>Loading run.<//><//>`;
  const c = config.value,
    job = live ?? detail.job,
    project = projectOf(c, job),
    prs = (job.prUrls || []).map(safeLink).filter(Boolean),
    ticket = ticketLink(c, job),
    report = detail.report,
    stop = stopOf(job.state),
    // A ticket in one of Forge's projects opens in the ticket panel; anything else keeps its tracker link.
    inFactory = factoryTicket(c, job),
    kind = `${job.historyOnly ? "Archived run" : RUN_KINDS[job.kind]?.[1] ?? "Ticket run"}${project ? ` in ${project.name}` : ""}`,
    // A waiting run's callout already carries the scheduler's note, and a report often repeats it.
    waiting = job.state === "waiting",
    answered = detail.resolvedInputId && detail.resolvedInputId === job.thread?.pendingId && job.reason === `${runtimeShortName()} is awaiting human input`;
  const stopButton = isOpen(job) && html`<${StopRunButton} job=${job} />`;
  const cleanup = html`<a class="btn btn-sm btn-icon" href=${`/cleanup?query=${encodeURIComponent(job.id)}`} onClick=${follow} aria-label="Cleanup review" title="Cleanup review"><${Icon} name="trash" /></a>`;
  return html`<${Page} class="run-detail" title=${html`${crumb} ${job.label} <${Tag} tone=${toneOf(job.state)}>${stateLabel(job.state)}<//>`}
    lead=${runTitle(job) || kind}
    actions=${stopButton}>
    <${ActionRow} class="run-actions" label=${job.label} toolbar menu=${stopButton}>
      ${job.threadId && html`<${ThreadAction} job=${job} embedded=${embedded} />`}
      ${prs.map((href) => html`<${Link} key=${href} compactPR class="btn btn-sm" href=${href}><${Icon} name="pullRequest" /><//>`)}
      ${ticket && !embedded && (inFactory ? html`<${Button} size="sm" icon="tag" label="Ticket" onClick=${() => openTicket(inFactory)} />` : html`<a class="btn btn-sm btn-icon" href=${ticket} target="_blank" rel="noopener noreferrer" aria-label="Ticket" title="Ticket"><${Icon} name="tag" /></a>`)}
      ${cleanup}
    <//>
    <ol class="run-track" aria-label="Progress">${STOPS.map((name, i) => html`<li key=${name} class=${i + 1 === stop ? "now" : i + 1 < stop ? "past" : ""} aria-current=${i + 1 === stop ? "step" : undefined}>${name}</li>`)}</ol>
    <div class="run-grid">
    <div>
    ${waiting && !answered && html`<p class="callout">${job.thread?.pending ? `${runtimeShortName()} ${waitingReason(job)}. ` : ""}${job.reason}</p>`}
    <${Facts}
      items=${[
        ["Run", project ? html`${kind.replace(` in ${project.name}`, "")} in <a href=${projectLink(c, project.trackerProjectId)} target="_blank" rel="noopener noreferrer"><${ProjectIcon} name=${project.name} />${project.name}</a>` : kind],
        ["Model", html`<${Icon} name=${providerIcon(providerOf(job))} label=${providerName(providerOf(job))} /> ${modelName(c, job)} <span class="muted mono">${job.modelSelection?.model}</span>`],
        ["Why this model", job.modelReason],
        ["Difficulty", job.difficulty && difficultyLabel(job.difficulty)],
        ["Started", html`${clockTime(job.createdAt)}, <${RelativeTime} at=${job.createdAt} />`],
        ["Last activity", job.lastExecutionAt && html`<${RelativeTime} at=${job.lastExecutionAt} />`],
        ["Your last reply", job.lastPersonalActivity && html`<${RelativeTime} at=${job.lastPersonalActivity} />`],
        ["Finished", job.completedAt && html`<${RelativeTime} at=${job.completedAt} />, after ${duration(job.createdAt, job.completedAt)}`],
        ["Branch", job.thread?.branch && html`<span class="mono">${job.thread.branch}</span>`],
        ["Worktree", job.thread?.worktreePath && html`<span class="mono">${job.thread.worktreePath}</span>`],
        [`${runtimeShortName()} thread`, job.thread && [job.thread.title, job.thread.status, job.thread.background?.length && `background: ${job.thread.background.join(", ")}`].filter(Boolean).join(", ")],
        ["Scheduler note", waiting ? null : job.reason],
      ]}
    />
    ${report &&
    html`<${Section} title="Report" aside=${html`<${Tag} tone=${report.status === "complete" ? "ok" : report.status === "awaiting-human" ? "attention" : ""}>${report.status}<//>`}>
      ${!(waiting && report.reason === job.reason) && html`<p class="report">${report.reason}</p>`}
      ${report.createdTaskIds?.length > 0 && html`<p class="muted small">Created ${report.createdTaskIds.length} ticket${report.createdTaskIds.length === 1 ? "" : "s"}.</p>`}
    <//>`}
    ${detail.timing && html`<${TimeSection} timing=${detail.timing} />`}
    </div>
    <${Section} title="Timeline">
      ${detail.events.length ? html`<${Timeline} events=${[...detail.events].reverse()} />` : html`<${Empty}>No events recorded for this run.<//>`}
    <//>
    </div>
  <//>`;
}
