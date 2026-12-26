import { queueCounts } from '../web/lib/format.js';
import type { Config } from './config.ts';
import { epicRows } from './plans.ts';
import { startedTickets, projectUnavailable, sessionTicketMetadata, sessionTicketStatus } from './session-tickets.ts';
import { jobLabel, type Store } from './store.ts';
import { inboxes, type TriageRow } from './triage.ts';
import { upstreamRows, repairRows } from './watches.ts';

// The lane publishes each inbox's queue from the live projections; rows follow the current config.
export function triageRows(c: Config, store: Store, now = Date.now()) {
  const rows = JSON.parse(store.get('triageStreams') || '[]') as TriageRow[];
  return inboxes(c).map(({ project, inbox }) => {
    const row: TriageRow = rows.find(row => row.inboxId === inbox.trackerProjectId && row.projectId === project.trackerProjectId)
      ?? { project: project.name, projectId: project.trackerProjectId, inboxId: inbox.trackerProjectId, label: inbox.label, synchronized: false, untriaged: null, failed: null, running: null, oldestUntriagedAt: null, promoted: null, queued: null, blocked: null, needsOwner: null, limit: null };
    // The limit is the current config's, so an edit shows before the next pass.
    return { ...row, limit: inbox.maxPromotionsPerDay ?? null, oldestAgeSeconds: row.oldestUntriagedAt ? Math.max(0, Math.round((now - Date.parse(row.oldestUntriagedAt)) / 1000)) : null };
  });
}
/** How many triage results the status read and the Triage page carry. */
export const TRIAGE_RESULTS = 30;
// Recent triage results, each promoted one with its ticket as the triage lane last read it and why it cannot start now.
// `listed` keeps a promoted ticket on the page's ticket list until a run launches, a queued run or chain takes it, or it leaves the ready statuses.
export function triageResults(c: Config, store: Store) {
  const promoted = JSON.parse(store.get('triagePromoted') || '{}') as Record<number, { taskId: string; projectId: string; status: string }>;
  const started = startedTickets(store);
  return store.events(TRIAGE_RESULTS, undefined, 'triage').map(event => {
    const t = promoted[event.id];
    if (!t) return event;
    const project = c.projects.find(p => p.trackerProjectId === t.projectId), ready = !project || project.readyStatuses.includes(t.status);
    const unavailable = projectUnavailable(project) ?? (ready ? null : `Ticket is ${t.status}; it must be in ${project!.readyStatuses.join(' or ')}`);
    const listed = event.data.outcome === 'promoted' && ready && !started(t.taskId);
    return { ...event, promotedTicket: { ...t, unavailable, listed } };
  });
}
const iso = (ms: string | null) => (ms && Number(ms) ? new Date(Number(ms)).toISOString() : null);
// Forge status, read from the Store on demand by the web page, forge_status and `forge status`.
// Only requested fields are built. Session tickets and triage share the Store's launch projection.
function readFields<K extends keyof ReturnType<typeof statusFields>>(c: Config, store: Store, fields?: readonly K[]) {
  const builders = statusFields(c, store);
  return Object.fromEntries((fields ?? Object.keys(builders) as K[]).map(key => [key, builders[key]()])) as { [P in K]: ReturnType<ReturnType<typeof statusFields>[P]> };
}
type Fields = ReturnType<typeof readFields>;
type StatusSnapshot = Fields & { queueCounts: ReturnType<typeof queueCounts> };
export function readStatus<K extends keyof Fields>(c: Config, store: Store, fields: readonly K[]): Pick<Fields, K>;
export function readStatus(c: Config, store: Store): StatusSnapshot;
export function readStatus(c: Config, store: Store, fields?: readonly (keyof Fields)[]) {
  if (fields) return readFields(c, store, fields);
  const status = readFields(c, store);
  return { ...status, queueCounts: queueCounts(status) };
}
const STATUS_PLAN_AGE = 86_400_000;
export function readCachedStatus(c: Config, store: Store, previous?: { status: StatusSnapshot; revisions: Record<string, number>; expiresAt: number }) {
  const revisions = store.statusRevisions();
  const fields = previous ? (Object.keys(previous.status) as (keyof StatusSnapshot)[])
    .filter((key): key is keyof Fields => key !== 'queueCounts' && revisions[key] !== previous.revisions[key]) : [];
  if (previous && previous.expiresAt <= Date.now()) {
    if (!fields.includes('plans')) fields.push('plans');
    if (!fields.includes('repairs')) fields.push('repairs');
  }
  const metadataOnly = previous && !fields.includes('sessionTickets') && revisions.sessionMeta !== previous.revisions.sessionMeta;
  if (previous && !fields.length && !metadataOnly) return previous;
  const status = previous ? { ...previous.status, ...readStatus(c, store, [...fields, 'at']) } : readStatus(c, store);
  if (previous && fields.some(key => ['upNext', 'epics', 'plans', 'jobs', 'sessionTickets', 'triageResults', 'triageReports'].includes(key))) {
    status.queueCounts = queueCounts(status);
  }
  if (metadataOnly) status.sessionTickets = { ...status.sessionTickets, ...sessionTicketMetadata(store) };
  const expiresAt = Math.min(
    ...status.plans.filter(plan => plan.state !== 'active').map(plan => Date.parse(plan.finishedAt ?? plan.createdAt) + STATUS_PLAN_AGE),
    ...status.repairs.flatMap(repair => repair.cooldownEndsAt ? [Date.parse(repair.cooldownEndsAt)] : []),
    Infinity,
  );
  return { status, revisions, expiresAt };
}
function statusFields(c: Config, store: Store) {
  return {
    journal: () => store.events(80),
    cleanupRevision: () => store.statusRevisions().cleanupRevision ?? 0,
    ticketKeyRevision: () => store.get('ticketKeyRevision') ?? undefined,
    work: () => JSON.parse(store.get('serviceWork') ?? 'null'),
    triageEnabled: () => !!c.triage?.enabled, triageStreams: () => triageRows(c, store), triageDecision: () => JSON.parse(store.get('triageDecision') ?? 'null'), triageResults: () => triageResults(c, store), triageReports: () => JSON.parse(store.get('triageReports') || '[]'), triageMatches: () => JSON.parse(store.get('triageMatches') || '[]'),
    enabled: () => c.enabled, upstreamEnabled: () => !!c.upstream?.enabled, concurrency: () => c.concurrency, at: () => new Date().toISOString(), upstreams: () => upstreamRows(c, store),
    repairEnabled: () => !!c.repair.enabled, repairs: () => repairRows(c, store), models: () => c.models, streams: () => JSON.parse(store.get('streams') ?? '[]'), decision: () => store.currentDecision(),
    discovery: () => c.projects.map(p => ({ projectId: p.trackerProjectId, lastAt: iso(store.get(`discoveryLast:${p.trackerProjectId}`)), nextAt: iso(store.get(`discoveryAfter:${p.trackerProjectId}`)) })),
    upNext: () => JSON.parse(store.get('upNext') ?? 'null'),
    plans: () => store.plans(new Date(Date.now() - STATUS_PLAN_AGE).toISOString()),
    epicDetailsRevision: () => Number(store.get('epicDetailsRevision') ?? 0),
    epics: () => epicRows(c, store), epicsError: () => JSON.parse(store.get('epicsError') || 'null'),
    sessionTickets: () => sessionTicketStatus(c, store),
    // Live runs and the last 30 completed ones; dismissed runs and older history stay in the Runs page.
    jobs: () => [...store.activeJobs(), ...store.finishedJobs(30)].map(job => ({ ...job, label: jobLabel(job) })),
    recent: () => store.recentJobs().map(job => ({ ...job, label: jobLabel(job) })),
  };
}
