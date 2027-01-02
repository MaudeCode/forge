import { createHash } from 'node:crypto';
import { createParser, type EventSourceMessage } from 'eventsource-parser';
import { z } from 'zod';
import { DIFFICULTIES, optionValues, TICKET_STATUSES, ticketKeyPattern } from '../web/lib/format.js';
import type { Config, Project } from './config.ts';
import { immutableProjection } from './read-cache.ts';
import { ReadContext, waitFor, readAll, readPhase } from './read-context.ts';
import { EPIC_READ_MS, ticketSchema, TicketNotFound, type FeedbackOutcome, type Ticket, type TicketRelation, type Tracker, type TrackerChange, type TrackerProject, type TrackerRules } from './tracker.ts';

// The Kanvil tracker: Forge's Tracker over Kanvil's HTTP API and durable SSE feed. Nothing outside this module
// sees Kanvil's wire schemas; tickets leave it as Forge's `Ticket`.

// One edit wakes a read and the next spoils it, since agents write a ticket and its links within a second of each other.
const READ_ATTEMPTS = 4;
class ChangedDuringRead extends Error { constructor(name: string) { super(`Kanvil ${name} changed during read`); } }
class KanvilError extends Error {
  readonly status: number; readonly code: string;
  constructor(status: number, code: string) { super(`Kanvil request failed (HTTP ${status}, ${code})`); this.status = status; this.code = code; }
}
const readinessSchema = ticketSchema.shape.readiness.unwrap();
type KanvilConfig = Config['tracker'];
const nativeTicket = ticketSchema.omit({ labels: true, readiness: true }).extend({
  status: z.enum(optionValues(TICKET_STATUSES)), key: z.string(), labels: z.array(z.string()), difficulty: z.enum(optionValues(DIFFICULTIES)).nullable(),
  automationReady: z.boolean(), holdReason: z.string().nullable(), archived: z.boolean(), parentId: z.string().nullable(),
  acceptanceCriteria: z.string(), version: z.number().int().positive(),
});
const epicSchema = z.object({
  id: z.string(), workspaceId: z.string(), title: z.string(), archived: z.boolean(),
  description: z.string().default(''), acceptanceCriteria: z.string().default(''),
  status: nativeTicket.shape.status.default('todo'), priority: ticketSchema.shape.priority.default('none'),
  assigneeId: z.string().nullable().default(null), labels: z.array(z.string()).default([]),
  version: nativeTicket.shape.version.optional(),
}).passthrough();
const epicCommentSchema = z.object({ id: z.string(), workspaceId: z.string(), epicId: z.string(), actorId: z.string(), body: z.string(), createdAt: z.string() });
type KanvilEpic = z.infer<typeof epicSchema>;
const projectSchema = z.object({ id: z.string(), workspaceId: z.string(), name: z.string(), key: z.string(), description: z.string().optional(), archivedAt: z.string().nullish(), quarantined: z.boolean().default(false) }).passthrough();
const snapshotSchema = z.object({ project: projectSchema, tickets: z.array(nativeTicket), cursor: z.string().regex(/^\d+$/) });
type Snapshot = { cursor: string; byId: Map<string, Ticket>; tickets: readonly Ticket[] };
type ProjectionRead<T> = { pending: Promise<T>; value?: T };
const eventSchema = z.object({ id: z.string().regex(/^\d+$/), projectId: z.string(), ticketId: z.string().nullable(), type: z.string(), data: z.record(z.string(), z.unknown()).optional() });
type Change = z.infer<typeof eventSchema> & TrackerChange;
type ProjectStream = { connected: boolean; ready: PromiseWithResolvers<void>; done?: Promise<void> };
function streamReady() {
  const ready = Promise.withResolvers<void>();
  // A retry can fail even when nobody is waiting for this attempt.
  void ready.promise.catch(() => {});
  return ready;
}
const normalized = (ticket: z.infer<typeof nativeTicket>): Ticket => ({ ...ticket, labels: ticket.labels.map(name => ({ name })) });

// HTTP and the durable SSE feed share the same project-scoped bearer credential. No subprocess or device login.
export class Kanvil implements Tracker {
  readonly name = 'Kanvil';
  readonly config: KanvilConfig;
  private readonly abort = new AbortController();
  private watching = false;
  revision = 0;
  get realtime() { return this.watching; }
  /** True while the durable feed is connected, so every ticket change bumps revision. */
  get synchronized() { return this.watching && this.connected; }
  // A version the projection already holds skips revision, but can still have moved a ticket between Epics.
  private heldChanges = 0;
  get catalogKey() {
    return this.connectionEpoch + ':' + createHash('sha256').update(process.env.KANVIL_API_KEY ?? '').digest('hex');
  }
  get readingKey() { return `${this.connectionEpoch}:${this.revision}:${this.heldChanges}`; }
  private connected = false;
  private subscription?: Promise<void>;
  private streamSignal?: AbortSignal;
  private changed?: (event?: Change) => void;
  private streamError?: (error: unknown) => void;
  private position?: string;
  private readonly projectStreams = new Map<string, ProjectStream>();
  private readonly tasksById = new Map<string, Ticket>();
  // The tickets read one by one while each list loads.
  private readonly loading = new Set<Map<string, Ticket>>();
  private readonly relationCache = new Map<string, Map<boolean, { pending: Promise<TicketRelation[]>; references?: Set<string> }>>();
  private readonly snapshots = new Map<string, ProjectionRead<Snapshot>>();
  private readonly eligibility = new Map<string, ProjectionRead<Ticket[]>>();
  // Epic records change on the workspace feed this client does not follow, so a reading also expires.
  private readonly epicReads = new Map<string, { pending: Promise<unknown>; at: number; revision: number; epoch: number }>();
  private readonly projectVersions = new Map<string, number>();
  private readonly metadataVersions = new Map<string, number>();
  // Keep ownership through invalidation so a replacement inventory can retire missing IDs.
  private readonly ticketProjects = new Map<string, string>();
  private readonly ticketVersions = new Map<string, number>();
  private readonly ownedProjects = new Map<string, Promise<void>>();
  private readonly dirty = new Map<string, Map<string, Change>>();
  private readonly refreshes = new Map<string, Promise<void>>();
  private readonly dependents = new Map<string, Set<string>>();
  private connectionEpoch = 0;
  private readonly mappings: Pick<Project, 'trackerProjectId' | 'trackerWorkspaceId'>[];
  private readonly projectWorkspaces = new Map<string, string>();
  constructor(config: KanvilConfig, mappings: Pick<Project, 'trackerProjectId' | 'trackerWorkspaceId'>[] = []) { this.config = config; this.mappings = mappings; }
  workspaceId(projectId: string) {
    const mapped = this.mappings.find(p => p.trackerProjectId === projectId);
    return mapped ? mapped.trackerWorkspaceId ?? this.config.workspaceId : this.projectWorkspaces.get(projectId) ?? this.config.workspaceId;
  }
  // An inbox or sibling project is not configured with its workspace, so find that before refusing one.
  private async inWorkspace(project: { id: string; workspaceId: string }) {
    if (project.workspaceId === this.workspaceId(project.id)) return true;
    if (this.projectWorkspaces.has(project.id) || this.mappings.some(p => p.trackerProjectId === project.id)) return false;
    await this.projects();
    return project.workspaceId === this.workspaceId(project.id);
  }
  private workspaceIds() { return [...new Set([this.config.workspaceId, ...this.mappings.map(p => this.workspaceId(p.trackerProjectId))])]; }
  async connect(signal?: AbortSignal) { signal?.throwIfAborted(); this.headers(); }
  private headers() {
    const token = process.env.KANVIL_API_KEY?.trim();
    if (!token) throw new Error('Set KANVIL_API_KEY for the scheduler account');
    return { Authorization: `Bearer ${token}`, 'X-Kanvil-Agent': 'Forge' };
  }
  private async response(path: string, signal?: AbortSignal, streaming = false) {
    try {
      return await fetch(new URL(`/api/v1${path}`, this.config.url), { headers: this.headers(), redirect: 'error',
        signal: AbortSignal.any([this.abort.signal, ...signal ? [signal] : [], ...streaming ? [] : [AbortSignal.timeout(30_000)]]) });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      // fetch errors can contain URLs or proxy credentials.
      throw new Error(this.abort.signal.aborted ? 'Kanvil client closed' : 'Kanvil connection failed');
    }
  }
  async request(path: string): Promise<unknown> {
    return readPhase('kanvil.read', async signal => {
      const response = await this.response(path, signal);
      if (!response.ok) await this.failure(response);
      try { return await response.json(); } catch { throw new Error('Kanvil returned invalid JSON'); }
    });
  }
  // Writes carry a caller-chosen requestId, so a retry after an uncertain response cannot apply twice.
  private async send(method: 'POST' | 'PATCH' | 'DELETE', path: string, body: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(new URL(`/api/v1${path}`, this.config.url), { method, headers: { ...this.headers(), 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)]) });
    } catch { throw new Error(this.abort.signal.aborted ? 'Kanvil client closed' : 'Kanvil connection failed'); }
    if (!response.ok) await this.failure(response);
    return response.json().catch(() => null);
  }
  async createTicket(projectId: string, fields: Record<string, unknown>, requestId: string) {
    const body = await this.send('POST', `/projects/${encodeURIComponent(projectId)}/tickets`, { ...fields, requestId }) as { ticket?: unknown } | null;
    return z.object({ id: z.string() }).passthrough().parse(body?.ticket ?? body);
  }
  async updateTicket(projectId: string, ticketId: string, expectedVersion: number, changes: Record<string, unknown>, requestId: string) {
    return this.send('PATCH', `/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}`, { expectedVersion, changes, requestId });
  }
  async recoverClaim(projectId: string, ticketId: string, input: { claimId?: string; reason: string; reschedule: true; expectedVersion: number }, requestId: string) {
    return this.send('POST', `/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}/claim/recover`, { ...input, confirmedStopped: true, requestId });
  }
  async addComment(projectId: string, ticketId: string, body: string, requestId: string) {
    return this.send('POST', `/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}/comments`, { body, requestId });
  }
  async setFeedbackOutcome(projectId: string, ticketId: string, expectedVersion: number, outcome: FeedbackOutcome, requestId: string) {
    const response = await this.send('POST', `/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}/feedback-outcome`, { expectedVersion, outcome, requestId });
    return z.object({ version: z.number().int().positive() }).parse(response).version;
  }
  async removeRelation(projectId: string, relationId: string, requestId: string) {
    return this.send('DELETE', `/projects/${encodeURIComponent(projectId)}/relations/${encodeURIComponent(relationId)}`, { requestId });
  }
  async addRelation(projectId: string, ticketId: string, targetId: string, type: 'duplicate' | 'related', requestId: string) {
    return this.send('POST', `/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}/relations`, { targetId, type, requestId });
  }
  async removeComments(projectId: string, ticketId: string, mine: (body: string) => boolean) {
    const project = `/projects/${encodeURIComponent(projectId)}`;
    const { items } = await this.allPages(`${project}/tickets/${encodeURIComponent(ticketId)}/comments`, z.object({ id: z.string(), body: z.string(), version: z.number().int().positive() }));
    for (const { id, version } of items.filter(comment => mine(comment.body))) await this.send('DELETE', `${project}/comments/${encodeURIComponent(id)}`, { expectedVersion: version });
  }
  private async duplicates(projectId: string, ticketId: string) {
    const rows = z.array(z.object({ sourceId: z.string(), targetId: z.string(), type: z.string(), sourceProjectId: z.string().optional() })).parse(await this.request(`/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}/relations`));
    return rows.filter(row => row.type === 'duplicate');
  }
  async duplicateOf(projectId: string, ticketId: string) {
    return (await this.duplicates(projectId, ticketId)).find(row => row.sourceId === ticketId)?.targetId ?? null;
  }
  async duplicatesOf(projectId: string, ticketId: string) {
    return (await this.duplicates(projectId, ticketId)).filter(row => row.targetId === ticketId && row.sourceProjectId === projectId).map(row => row.sourceId);
  }
  private async failure(response: Response): Promise<never> {
    const error = z.object({ error: z.object({ code: z.string().regex(/^[a-z_]+$/) }) }).safeParse(await response.json().catch(() => null));
    const code = error.success ? error.data.error.code : 'unclassified';
    if (response.status === 404 && code === 'not_found') throw new TicketNotFound('Kanvil ticket not found or inaccessible');
    throw new KanvilError(response.status, code);
  }
  async workspaces() { return z.array(z.object({ id: z.string(), name: z.string() })).parse(await this.request('/workspaces')); }
  // The picker sees all accessible projects; runtime inventories stay within the configured workspaces.
  async projects(all = false) {
    const groups = await readAll((all ? [undefined] : this.workspaceIds()).map(async workspaceId => {
      const projects = z.array(projectSchema).parse(await this.request(workspaceId ? `/projects?workspaceId=${encodeURIComponent(workspaceId)}` : '/projects'));
      if (workspaceId && projects.some(p => p.workspaceId !== workspaceId)) throw new Error('Kanvil project workspace mismatch');
      return projects;
    }));
    return groups.flat().filter(p => !p.archivedAt).map(p => { if (!all) this.projectWorkspaces.set(p.id, p.workspaceId); return { ...p, slug: p.key }; });
  }
  async columns(projectId: string) {
    const states = z.array(z.object({ category: z.enum(optionValues(TICKET_STATUSES)), name: z.string(), position: z.number() })).parse(await this.request(`/projects/${encodeURIComponent(projectId)}/workflow`));
    // Forge selects native categories, including every custom state in the category.
    return [...new Map(states.map(s => [s.category, { slug: s.category, name: s.category.replaceAll('_', ' '), isFinal: ['done', 'cancelled'].includes(s.category), position: s.position }])).values()];
  }
  async labels(projects?: { id: string }[]) {
    const rows = await readAll((projects ?? await this.projects()).map(p => this.request(`/projects/${encodeURIComponent(p.id)}/labels/catalog`)));
    return [...new Set(rows.flatMap(r => z.array(z.object({ name: z.string() })).parse(r).map(l => l.name)))].sort();
  }
  // Every row of a list, or an error when the list moved while it was read. `check` sees each row as its page arrives, before
  // the next request, so it can refuse a row or register it; `name` says which list failed.
  private async allPages<T>(path: string, row: z.ZodType<T>, { query = {}, check, name = 'list' }: { query?: Record<string, string>; check?: (item: T) => void; name?: string } = {}) {
    const items: T[] = [];
    let total: number | undefined, restrictedCount: number | undefined;
    do {
      const page = z.object({ items: z.array(row), total: z.number().int().nonnegative(), restrictedCount: z.number().int().nonnegative().optional() })
        .parse(await this.request(`${path}?${new URLSearchParams({ ...query, limit: '100', offset: String(items.length) })}`));
      if ((total !== undefined && total !== page.total) || (!page.items.length && items.length < page.total)) throw new Error(`Kanvil ${name} changed during pagination`);
      if (check) page.items.forEach(item => check(item));
      total = page.total; restrictedCount = page.restrictedCount; items.push(...page.items);
      if (items.length > total) throw new Error(`Kanvil ${name} count mismatch`);
    } while (items.length < total);
    return { items, restrictedCount };
  }
  // Archived Epics are included so a start can refuse one by name. A Kanvil without Epics has none.
  async epics(fresh = false): Promise<KanvilEpic[]> {
    return this.epicRead('epics', fresh, async () => (await readAll(this.workspaceIds().map(async workspaceId => {
      try {
        const { items } = await this.allPages(`/workspaces/${encodeURIComponent(workspaceId)}/epics`, epicSchema, { query: { archived: 'include' } });
        if (items.some(epic => epic.workspaceId !== workspaceId)) throw new Error('Kanvil Epic workspace mismatch');
        return items;
      } catch (error) { if (error instanceof TicketNotFound || error instanceof KanvilError && error.status === 404) return []; throw error; }
    }))).flat());
  }
  // While the feed is synchronized a reading is kept until any ticket change, a reconnect or EPIC_READ_MS; callers during a read share it.
  private epicRead<T>(key: string, fresh: boolean, read: () => Promise<T>): Promise<T> {
    if (!this.synchronized) return read();
    let entry = this.epicReads.get(key);
    if (fresh || !entry || entry.revision !== this.revision || entry.epoch !== this.connectionEpoch || Date.now() - entry.at >= EPIC_READ_MS) {
      const pending = new ReadContext().run(read);
      entry = { pending, at: Date.now(), revision: this.revision, epoch: this.connectionEpoch };
      this.epicReads.set(key, entry);
      void pending.catch(() => { if (this.epicReads.get(key)?.pending === pending) this.epicReads.delete(key); });
    }
    const pending = entry.pending as Promise<T>;
    return readPhase('kanvil.epics', signal => waitFor(pending, signal));
  }
  // A fresh workspace record for the panel, independent of the plan that may be running it.
  async epic(epicId: string) {
    let epic: KanvilEpic | undefined;
    for (const workspaceId of this.workspaceIds()) {
      try {
        const row = epicSchema.parse(await this.request(`/workspaces/${encodeURIComponent(workspaceId)}/epics/${encodeURIComponent(epicId)}`));
        if (row.id !== epicId || row.workspaceId !== workspaceId) throw new Error('Kanvil Epic ownership mismatch');
        epic = row; break;
      } catch (error) {
        if (error instanceof TicketNotFound || error instanceof KanvilError && error.status === 404) continue;
        throw error;
      }
    }
    if (!epic) throw new TicketNotFound('Kanvil Epic not found or inaccessible');
    const base = `/workspaces/${encodeURIComponent(epic.workspaceId)}`;
    const comments = await this.allPages(`${base}/epics/${encodeURIComponent(epic.id)}/comments`, epicCommentSchema).catch(error => {
      // Older Kanvil versions have Epics but no workspace discussion endpoint.
      if (error instanceof TicketNotFound || error instanceof KanvilError && error.status === 404 && error.code === 'unclassified') return { items: [] };
      throw error;
    });
    if (comments.items.some(row => row.workspaceId !== epic.workspaceId || row.epicId !== epic.id)) throw new Error('Kanvil Epic discussion ownership mismatch');
    const members = epic.assigneeId || comments.items.length
      ? z.array(z.object({ userId: z.string(), name: z.string() })).parse(await this.request(`${base}/members`)) : [];
    return { epic, comments: comments.items, members };
  }
  // The tickets the caller can read and a count of the rest. A missing Epic stays an error: a running plan must not read it as empty.
  async epicTickets(epicId: string, fresh = false) {
    return this.epicRead(`tickets:${epicId}`, fresh, async () => {
      const workspaceId = this.workspaceIds().length === 1 ? this.config.workspaceId : (await this.epics(fresh)).find(epic => epic.id === epicId)?.workspaceId;
      if (!workspaceId) throw new TicketNotFound('Kanvil Epic not found or inaccessible');
      const { items, restrictedCount } = await this.allPages(`/workspaces/${encodeURIComponent(workspaceId)}/epics/${encodeURIComponent(epicId)}/tickets`, nativeTicket);
      if (restrictedCount === undefined) throw new Error('Kanvil Epic read omitted its restricted count');
      return { tickets: items.map(normalized), restrictedCount };
    });
  }
  async updateEpic(epic: Pick<KanvilEpic, 'id' | 'workspaceId' | 'version'>, changes: { status: string }, requestId: string) {
    const updated = await this.send('PATCH', `/workspaces/${encodeURIComponent(epic.workspaceId)}/epics/${encodeURIComponent(epic.id)}`, { ...changes, expectedVersion: epic.version, requestId });
    this.epicReads.delete('epics');
    return updated;
  }
  generations() { return { epoch: this.connectionEpoch, projects: new Map(this.projectVersions), metadata: new Map(this.metadataVersions), tickets: new Map(this.ticketVersions) }; }
  unchanged(before: ReturnType<Kanvil['generations']>, projects: Iterable<string>, tickets?: Iterable<string>) {
    return before.epoch === this.connectionEpoch && [...projects].every(id => tickets
      ? (before.metadata.get(id) ?? 0) === (this.metadataVersions.get(id) ?? 0)
      : (before.projects.get(id) ?? 0) === (this.projectVersions.get(id) ?? 0))
      && (!tickets || [...tickets].every(id => (before.tickets.get(id) ?? 0) === (this.ticketVersions.get(id) ?? 0)));
  }
  private touchProject(projectId: string) { this.projectVersions.set(projectId, (this.projectVersions.get(projectId) ?? 0) + 1); }
  private dependent(ticketId: string, projectId: string) {
    if (!this.dependents.has(ticketId)) this.dependents.set(ticketId, new Set());
    this.dependents.get(ticketId)!.add(projectId);
  }
  async project(projectId: string): Promise<TrackerProject> {
    const project = projectSchema.parse(await this.request(`/projects/${encodeURIComponent(projectId)}`));
    if (project.id !== projectId || !await this.inWorkspace(project)) throw new Error('Kanvil project workspace mismatch');
    return { ...project, slug: project.key };
  }
  private async ownedProject(projectId: string): Promise<void> {
    if (this.watching) await this.ensureProjectStream(projectId);
    if (!this.ownedProjects.has(projectId)) {
      const pending = new ReadContext().run(async () => { await this.project(projectId); });
      this.ownedProjects.set(projectId, pending);
      void pending.catch(() => { if (this.ownedProjects.get(projectId) === pending) this.ownedProjects.delete(projectId); });
    }
    const pending = this.ownedProjects.get(projectId)!;
    await readPhase('kanvil.project', signal => waitFor(pending, signal));
    if (this.ownedProjects.get(projectId) !== pending) return this.ownedProject(projectId);
  }
  // A list a change spoiled is read again, joining the read another caller started since. Steady changes still fail it.
  private async reread<T>(read: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try { return await read(); } catch (error) { if (!(error instanceof ChangedDuringRead) || attempt === READ_ATTEMPTS) throw error; }
    }
  }
  // Refuses a list that a change event or a direct ticket read overtook while it loaded. Eligibility omits archived tickets.
  // `keep` runs in the same turn as that check, so no change can land between them.
  private async current<T, R>(name: 'eligibility' | 'snapshot', projectId: string, load: () => Promise<T>, tickets: (list: T) => { id: string; version: number }[], keep: (list: T) => R): Promise<R> {
    const before = this.generations(), direct = new Map<string, Ticket>();
    this.loading.add(direct);
    try {
      const list = await load(), versions = new Map(tickets(list).map(row => [row.id, row.version]));
      const overtaken = [...direct.values()].some(task => task.projectId === projectId
        && (versions.has(task.id) || name === 'snapshot' || !task.archived) && (versions.get(task.id) ?? 0) < (task.version ?? 0));
      if (overtaken || !this.unchanged(before, [projectId])) throw new ChangedDuringRead(name);
      return keep(list);
    } finally { this.loading.delete(direct); }
  }
  private eligibleTasks(projectId: string) { return this.reread(() => this.readEligibility(projectId)); }
  private async readEligibility(projectId: string): Promise<Ticket[]> {
    await this.ownedProject(projectId);
    if (!this.eligibility.has(projectId)) {
      const pending = new ReadContext().run(async () => {
        const ids = new Set<string>();
        return this.current('eligibility', projectId, () => this.allPages(`/projects/${encodeURIComponent(projectId)}/eligibility`, z.object({ ticket: nativeTicket, readiness: readinessSchema }), {
          name: 'eligibility', query: { view: 'full' }, check: ({ ticket, readiness }) => {
            if (ids.has(ticket.id) || ticket.projectId !== projectId || ticket.archived) throw new Error('Kanvil eligibility ownership mismatch');
            ids.add(ticket.id);
            // Registered page by page: a blocker that changes while a later page is read must fail the check below.
            for (const reason of readiness.reasons) if (reason.ticketId) this.dependent(reason.ticketId, projectId);
          },
        }), ({ items }) => items.map(item => item.ticket), ({ items }) => {
          const tasks: Ticket[] = items.map(({ ticket, readiness }) => ({ ...normalized(ticket), readiness }));
          for (const task of tasks) this.rememberTask(task);
          return tasks;
        });
      });
      if (!this.watching) return readPhase('kanvil.eligibility', signal => waitFor(pending, signal));
      const entry: ProjectionRead<Ticket[]> = { pending };
      this.eligibility.set(projectId, entry);
      void pending.then(value => { entry.value = value; }, () => { if (this.eligibility.get(projectId) === entry) this.eligibility.delete(projectId); });
    }
    const { pending } = this.eligibility.get(projectId)!;
    return readPhase('kanvil.eligibility', signal => waitFor(pending, signal));
  }
  async searchTickets(workspaceId: string, phrase: string) {
    const query = new URLSearchParams({ workspaceId, q: `"${phrase}"`, view: 'full', limit: '50' });
    const { items } = z.object({ items: z.array(z.object({ ticket: nativeTicket, project: z.object({ id: z.string() }) })) })
      .parse(await this.request(`/tickets/search?${query}`));
    if (items.length >= 50) throw new Error('Incomplete Kanvil ticket search');
    return items.map(({ ticket, project }) => {
      if (ticket.projectId !== project.id || (ticket.workspaceId !== undefined && ticket.workspaceId !== workspaceId))
        throw new Error('Kanvil search ownership mismatch');
      return { ...normalized(ticket), workspaceId };
    });
  }
  async findTask(key: string, projectId: string) { await this.ownedProject(projectId); return this.task(key, projectId); }
  private rememberTask(task: Ticket) {
    // A new parent cannot yet have the child in its cached relations.
    if (task.parentId && task.parentId !== this.tasksById.get(task.id)?.parentId) this.relationCache.delete(task.parentId);
    if (this.dependents.has(task.id) || this.ticketVersions.has(task.id)) this.ticketProjects.set(task.id, task.projectId);
    this.tasksById.set(task.id, task);
  }
  private pruneMissing(projectId: string, byId: Map<string, Ticket>) {
    let retired = false;
    for (const [id, owner] of this.ticketProjects) {
      if (owner !== projectId || byId.has(id)) continue;
      this.ticketProjects.delete(id);
      if (this.ticketVersions.delete(id)) retired = true;
      this.dependents.delete(id);
    }
    // A removed generation must not compare equal to a pre-change absence.
    if (retired) this.metadataVersions.set(projectId, (this.metadataVersions.get(projectId) ?? 0) + 1);
  }
  private snapshot(projectId: string) { return this.reread(() => this.readSnapshot(projectId)); }
  private async readSnapshot(projectId: string): Promise<Snapshot> {
    const read = () => this.current('snapshot', projectId, async () => {
      const snapshot = snapshotSchema.parse(await this.request(`/snapshot?projectId=${encodeURIComponent(projectId)}`));
      if (snapshot.project.id !== projectId || snapshot.tickets.some(t => t.projectId !== projectId) || !await this.inWorkspace(snapshot.project)) throw new Error('Kanvil snapshot ownership mismatch');
      return snapshot;
    }, snapshot => snapshot.tickets, snapshot => {
      const tickets = immutableProjection(snapshot.tickets.map(normalized));
      const byId = new Map(tickets.map(ticket => [ticket.id, ticket]));
      this.pruneMissing(projectId, byId);
      for (const ticket of tickets) this.rememberTask(ticket);
      return { cursor: snapshot.cursor, tickets, byId };
    });
    if (!this.watching) return read();
    if (!this.connected) throw new Error('Kanvil event stream is not synchronized');
    await this.ensureProjectStream(projectId);
    if (!this.snapshots.has(projectId)) {
      const entry: ProjectionRead<Snapshot> = { pending: new ReadContext().run(read) };
      entry.pending = entry.pending.then(value => { entry.value = value; return value; }).catch(error => { if (this.snapshots.get(projectId) === entry) this.snapshots.delete(projectId); throw error; });
      this.snapshots.set(projectId, entry);
    }
    if (this.dirty.get(projectId)?.size || this.refreshes.has(projectId)) await this.refreshChanges(projectId);
    const pending = this.snapshots.get(projectId)?.pending;
    if (!pending) return this.readSnapshot(projectId);
    return readPhase('kanvil.snapshot', signal => waitFor(pending, signal));
  }
  async tasks(projectId: string, statuses?: string[], includeArchived = false): Promise<Ticket[]> {
    if (!includeArchived && statuses?.length && statuses.every(status => ['backlog', 'todo', 'in_progress', 'in_review'].includes(status))) return (await this.eligibleTasks(projectId)).filter(task => statuses.includes(task.status));
    return (await this.snapshot(projectId)).tickets.filter(t => (includeArchived || !t.archived) && (!statuses || statuses.includes(t.status))).map(ticket => {
      const cached = this.tasksById.get(ticket.id);
      return cached?.readiness && cached.version === ticket.version ? { ...ticket, readiness: cached.readiness } : ticket;
    });
  }
  async task(id: string, projectId?: string, cached = false): Promise<Ticket> {
    if (cached && this.watching && this.connected) {
      const owner = projectId ?? this.ticketProjects.get(id);
      const task = this.tasksById.get(id) ?? (owner && !this.dirty.get(owner)?.has(id) && this.snapshots.get(owner)?.value?.byId.get(id));
      if (task) { await this.ensureProjectStream(task.projectId); return task; }
    }
    const revision = this.generations();
    projectId ??= this.tasksById.get(id)?.projectId;
    if (!projectId || ticketKeyPattern.test(id)) {
      const resolved = z.object({ ticket: nativeTicket }).parse(await this.request(`/tickets/resolve?ticketId=${encodeURIComponent(id)}`));
      if (projectId && resolved.ticket.projectId !== projectId) throw new Error('Kanvil ticket moved to another project');
      projectId = resolved.ticket.projectId; id = resolved.ticket.id;
    }
    const result = z.object({ ticket: nativeTicket, readiness: readinessSchema, claim: ticketSchema.shape.claim }).parse(await this.request(`/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(id)}`));
    if (result.ticket.projectId !== projectId || (result.ticket.id !== id && result.ticket.key !== id)) throw new Error('Kanvil ticket identity mismatch');
    const task = { ...normalized(result.ticket), readiness: result.readiness, claim: result.claim };
    if (this.watching) await this.ensureProjectStream(task.projectId);
    if (!this.watching) this.rememberTask(task);
    else if (this.connected && this.unchanged(revision, [task.projectId])) {
      const { id: ticketId, version } = result.ticket;
      const previous = this.tasksById.get(ticketId)?.version;
      if (previous && previous > version) return task;
      for (const direct of this.loading) direct.set(ticketId, task);
      // A write readback can beat the feed. Publish it without advancing the SSE cursor.
      if (!this.dirty.get(projectId)?.has(ticketId) && (previous && previous < version || !this.projectionsHold(task, version, true))) {
        this.invalidateReadiness(projectId, ticketId);
        this.revision++;
        this.invalidateRelations(ticketId);
        this.updateSnapshot(projectId, ticketId, task);
      }
      this.rememberTask(task);
    }
    return task;
  }
  async eligibleTask(task: Ticket): Promise<Ticket> {
    if (this.watching) await this.ensureProjectStream(task.projectId);
    const cached = this.tasksById.get(task.id);
    if (this.watching && this.connected && cached?.readiness && cached.version === task.version) return cached;
    return this.task(task.id, task.projectId);
  }
  async relations(id: string, fresh = true, includeChildren = true, knownTask?: Ticket): Promise<TicketRelation[]> {
    if (fresh || !this.watching || !this.connected) return this.readRelations(id, fresh, includeChildren, knownTask);
    let variants = this.relationCache.get(id);
    if (!variants) { variants = new Map(); this.relationCache.set(id, variants); }
    if (!variants.has(includeChildren)) {
      const cache = variants;
      const pending = new ReadContext().run(() => this.readRelations(id, false, includeChildren, knownTask));
      cache.set(includeChildren, { pending });
      void pending.then(rows => {
        const entry = cache.get(includeChildren);
        if (entry?.pending === pending) entry.references = new Set(rows.flatMap(r => [r.sourceTaskId, r.targetTaskId]));
      }, () => { if (cache.get(includeChildren)?.pending === pending) cache.delete(includeChildren); });
    }
    return readPhase('kanvil.relations', signal => waitFor(variants!.get(includeChildren)!.pending, signal));
  }
  private invalidateRelations(ticketId: string) {
    this.relationCache.delete(ticketId);
    for (const [id, variants] of this.relationCache) {
      // An unfinished read may still include the changed endpoint.
      for (const entry of variants.values()) if (!entry.references || entry.references.has(ticketId)) {
        this.relationCache.delete(id);
        break;
      }
    }
  }
  private async readRelations(id: string, fresh: boolean, includeChildren: boolean, knownTask?: Ticket): Promise<TicketRelation[]> {
    const task = knownTask ?? await this.task(id, undefined, !fresh), projectId = task.projectId;
    if (task.id !== id && task.key !== id) throw new Error('Kanvil relation identity mismatch');
    const path = `/projects/${encodeURIComponent(projectId)}/tickets`;
    const readChildren = async () => {
      if (!includeChildren) return [];
      const children = new Set<string>();
      const { items } = await this.allPages(path, nativeTicket, {
        name: 'children', query: { parentId: id, archived: 'include', sort: 'number', order: 'asc' }, check: child => {
          if (children.has(child.id) || child.parentId !== task.id || child.projectId !== projectId) throw new Error('Kanvil child ownership mismatch');
          children.add(child.id);
        },
      });
      return items.map((child): TicketRelation => ({ sourceTaskId: id, targetTaskId: child.id, relationType: 'subtask' }));
    };
    const [rows, children] = await readAll([
      this.request(`${path}/${encodeURIComponent(id)}/relations`).then(value => z.array(z.object({ sourceId: z.string(), targetId: z.string(), type: z.string() })).parse(value)),
      readChildren(),
    ]);
    const relations: TicketRelation[] = rows.filter(r => r.type === 'blocks').map(r => ({ sourceTaskId: r.sourceId, targetTaskId: r.targetId, relationType: 'blocks' }));
    for (const relation of relations) this.dependent(relation.sourceTaskId, projectId);
    if (task.parentId) this.dependent(task.parentId, projectId);
    if (task.parentId) relations.push({ sourceTaskId: task.parentId, targetTaskId: task.id, relationType: 'subtask' });
    return [...relations, ...children];
  }
  // The live projection only: no request, and nothing while the stream or any pending change is unsettled.
  cachedTickets(projectId: string): readonly Ticket[] | undefined {
    const snapshot = this.snapshots.get(projectId)?.value;
    if (!this.watching || !this.projectSynchronized(projectId) || !snapshot || this.dirty.get(projectId)?.size || this.refreshes.has(projectId)) return undefined;
    return snapshot.tickets;
  }
  projectSynchronized(projectId: string) { return this.connected && this.projectStreams.get(projectId)?.connected === true; }
  // Unscoped feeds cannot report membership revocation after the caller loses visibility.
  // A scoped stream revalidates that project's access, without polling its inventory.
  async ensureProjectStream(projectId: string) {
    if (!this.watching) return;
    if (!this.connected) throw new Error('Kanvil event stream is not synchronized');
    let entry = this.projectStreams.get(projectId);
    if (!entry) {
      entry = { connected: false, ready: streamReady() };
      this.projectStreams.set(projectId, entry);
      entry.done = new ReadContext().run(() => this.follow(this.changed!, this.streamSignal!, this.streamError, projectId));
    }
    const pending = entry.ready.promise;
    if (!entry.connected) await readPhase('kanvil.project-stream', async signal => {
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(new Error('Kanvil project stream unavailable')), 30_000);
      try { await waitFor(pending, AbortSignal.any([timeout.signal, this.streamSignal!, ...signal ? [signal] : []])); }
      finally { clearTimeout(timer); }
    });
    if (!this.projectSynchronized(projectId)) throw new Error('Kanvil project stream is not synchronized');
  }
  private invalidateProject(projectId: string) {
    this.snapshots.delete(projectId);
    this.eligibility.delete(projectId); this.ownedProjects.delete(projectId); this.dirty.delete(projectId);
    for (const [id, task] of this.tasksById) if (task.projectId === projectId) this.tasksById.delete(id);
    for (const id of this.relationCache.keys()) if (!this.tasksById.has(id) || this.tasksById.get(id)?.projectId === projectId) this.relationCache.delete(id);
  }
  private updateSnapshot(projectId: string, ticketId: string, task?: Ticket) {
    const snapshot = this.snapshots.get(projectId)?.value;
    if (!snapshot) return;
    if (task) {
      const { readiness, ...ticket } = task;
      snapshot.byId.set(ticketId, immutableProjection(ticket));
    } else snapshot.byId.delete(ticketId);
    if (!this.refreshes.has(projectId)) snapshot.tickets = Object.freeze([...snapshot.byId.values()]);
  }
  // A pending projection cannot vouch for a version, except to a direct read: it compares its rows with that read when it finishes.
  // A completed eligibility list excludes archived tickets.
  private projectionsHold(task: Ticket, version: number, direct = false) {
    const snapshot = this.snapshots.get(task.projectId), eligibility = this.eligibility.get(task.projectId);
    if (snapshot && (snapshot.value || !direct) && (snapshot.value?.byId.get(task.id)?.version ?? 0) < version) return false;
    if (!eligibility || direct && !eligibility.value) return true;
    const listed = eligibility.value?.find(t => t.id === task.id);
    return listed ? (listed.version ?? 0) >= version : !!eligibility.value && !!task.archived;
  }
  private invalidateReadiness(projectId: string, ticketId: string | null) {
    this.touchProject(projectId); this.eligibility.delete(projectId);
    if (ticketId) {
      this.ticketProjects.set(ticketId, projectId);
      this.ticketVersions.set(ticketId, (this.ticketVersions.get(ticketId) ?? 0) + 1);
    } else this.metadataVersions.set(projectId, (this.metadataVersions.get(projectId) ?? 0) + 1);
    const dependents = ticketId ? this.dependents.get(ticketId) : undefined;
    for (const id of dependents ?? []) { this.touchProject(id); this.eligibility.delete(id); }
    // Chains can reuse individual readiness even after the bulk list is gone.
    const clearProject = !this.snapshots.get(projectId)?.value;
    if (clearProject || dependents) for (const [id, task] of this.tasksById) {
      if (task.readiness && (clearProject && task.projectId === projectId || dependents?.has(task.projectId))) {
        this.tasksById.set(id, { ...task, readiness: undefined });
      }
    }
  }
  private applyChange(change: Change) {
    const cached = change.ticketId ? this.tasksById.get(change.ticketId) : undefined;
    // A held version can still have changed a parent or blocker that cached relations were read before.
    if (change.ticketId) this.invalidateRelations(change.ticketId);
    if (change.type === 'ticket.updated' && typeof change.data?.version === 'number' && cached?.version && cached.version >= change.data.version
      && cached.projectId === change.projectId && this.projectionsHold(cached, change.data.version)
      && ![...this.dependents.get(cached.id) ?? []].some(id => this.eligibility.has(id))) return false;
    this.invalidateReadiness(change.projectId, change.ticketId);
    if (change.ticketId) this.tasksById.delete(change.ticketId);
    const snapshot = this.snapshots.get(change.projectId)?.value;
    if (!change.ticketId || /^(project|workspace|workflow)\./.test(change.type)) {
      this.invalidateProject(change.projectId); return;
    }
    if (!snapshot) {
      this.snapshots.delete(change.projectId);
      return;
    }
    if (BigInt(change.id) <= BigInt(snapshot.cursor)) return;
    if (['ticket.deleted', 'ticket.moved_away'].includes(change.type)) {
      this.updateSnapshot(change.projectId, change.ticketId);
      this.dirty.get(change.projectId)?.delete(change.ticketId);
    } else {
      if (!this.dirty.has(change.projectId)) this.dirty.set(change.projectId, new Map());
      this.dirty.get(change.projectId)!.set(change.ticketId, change);
    }
    snapshot.cursor = change.id;
  }
  private async refreshChanges(projectId: string) {
    if (!this.refreshes.has(projectId)) {
      const changes = [...this.dirty.get(projectId)!.values()];
      const pending = new ReadContext().run(async () => {
        for (let start = 0; start < changes.length; start += 6) await readAll(changes.slice(start, start + 6).map(async change => {
          let task: Ticket | undefined;
          try { task = await this.task(change.ticketId!, projectId); } catch (error) { if (!(error instanceof TicketNotFound)) throw error; }
          if (this.dirty.get(projectId)?.get(change.ticketId!) !== change) return;
          this.updateSnapshot(projectId, change.ticketId!, task);
          this.dirty.get(projectId)?.delete(change.ticketId!);
        }));
      });
      this.refreshes.set(projectId, pending);
      void pending.finally(() => {
        if (this.refreshes.get(projectId) !== pending) return;
        this.refreshes.delete(projectId);
        // Publish once per batch, including any successful rows when another read failed.
        const snapshot = this.snapshots.get(projectId)?.value;
        if (snapshot) snapshot.tickets = Object.freeze([...snapshot.byId.values()]);
      }).catch(() => {});
    }
    return readPhase('kanvil.changes', signal => waitFor(this.refreshes.get(projectId)!, signal));
  }
  // In-memory projection and cursor share a lifetime. Restart always starts with fresh snapshots, never a cursor alone.
  subscribe(onChange: (event?: Change) => void, signal: AbortSignal, onError?: (error: unknown) => void) {
    if (this.subscription) throw new Error('Kanvil subscription already active');
    this.watching = true;
    const abort = AbortSignal.any([signal, this.abort.signal]);
    this.streamSignal = abort; this.changed = onChange; this.streamError = onError;
    return this.subscription = new ReadContext().run(() => this.follow(onChange, abort, onError));
  }
  private async follow(onChange: (event?: Change) => void, signal: AbortSignal, onError?: (error: unknown) => void, projectId?: string) {
    let cursor: string | undefined = projectId ? this.position : undefined, backoff = 1000;
    while (!signal.aborted) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const cancel = () => { void reader?.cancel().catch(() => {}); };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        if (!cursor) cursor = z.object({ cursor: z.string().regex(/^\d+$/) }).parse(await this.request('/checkpoint')).cursor;
        const response = await this.response(`/events?cursor=${cursor}${projectId ? `&projectId=${encodeURIComponent(projectId)}` : ''}`, signal, true);
        if (response.status === 410) { await response.body?.cancel(); cursor = undefined; if (projectId) this.invalidateProject(projectId); else this.snapshots.clear(); continue; }
        if (!response.ok) await this.failure(response);
        if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) throw new Error('Kanvil returned an invalid event stream');
        reader = response.body.getReader();
        const messages: EventSourceMessage[] = [];
        const parser = createParser({ maxBufferSize: 1_000_000, onEvent: event => messages.push(event), onError: () => { throw new Error('Kanvil returned invalid SSE'); } });
        const decoder = new TextDecoder();
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error('Kanvil event stream ended');
          parser.feed(decoder.decode(chunk.value, { stream: true }));
          for (const message of messages.splice(0)) {
            if (message.event === 'error') {
              const error = z.object({ status: z.number(), code: z.string().regex(/^[a-z_]+$/) }).parse(JSON.parse(message.data));
              throw new KanvilError(error.status, error.code);
            }
            if (message.event !== 'change' && message.event !== 'checkpoint') continue;
            const id = z.string().regex(/^\d+$/).parse(message.id);
            if (message.event === 'checkpoint' && z.object({ cursor: z.string() }).parse(JSON.parse(message.data)).cursor !== id) throw new Error('Kanvil checkpoint cursor mismatch');
            if (!projectId && message.event === 'change' && BigInt(id) > BigInt(cursor)) {
              const change = eventSchema.parse(JSON.parse(message.data));
              if (change.id !== id) throw new Error('Kanvil event cursor mismatch');
              if (!/^(comment|evidence)\./.test(change.type)) {
                // A version the projection already holds can still have moved a ticket between Epics.
                if (change.ticketId) this.epicReads.clear();
                if (this.applyChange(change) !== false) this.revision++; else this.heldChanges++;
                onChange(change);
              } // Invalidation and notification precede cursor advancement.
            }
            if (projectId) {
              const entry = this.projectStreams.get(projectId)!;
              if (!entry.connected) { entry.connected = true; entry.ready.resolve(); this.revision++; this.touchProject(projectId); this.metadataVersions.set(projectId, (this.metadataVersions.get(projectId) ?? 0) + 1); onChange({ id, projectId, ticketId: null, type: 'stream.connected' }); }
            } else if (!this.connected) { this.connected = true; this.revision++; this.connectionEpoch++; onChange(); }
            if (BigInt(id) > BigInt(cursor)) cursor = id;
            if (!projectId) this.position = cursor;
            backoff = 1000;
          }
        }
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof KanvilError && error.status === 410) cursor = undefined;
        onError?.(error);
      } finally {
        signal.removeEventListener('abort', cancel);
        if (projectId) {
          const entry = this.projectStreams.get(projectId)!;
          const wasConnected = entry.connected;
          entry.connected = false; entry.ready.reject(new Error('Kanvil project stream is not synchronized'));
          if (!signal.aborted) entry.ready = streamReady();
          this.revision++; this.touchProject(projectId); this.metadataVersions.set(projectId, (this.metadataVersions.get(projectId) ?? 0) + 1); this.invalidateProject(projectId);
          await reader?.cancel().catch(() => {});
          if (wasConnected && !signal.aborted) onChange({ id: cursor ?? '0', projectId, ticketId: null, type: 'stream.disconnected' });
        } else {
          const wasConnected = this.connected;
          this.connected = false; this.revision++; this.connectionEpoch++;
          this.eligibility.clear(); this.ownedProjects.clear(); this.dirty.clear();
          this.tasksById.clear(); this.relationCache.clear();
          this.ticketVersions.clear(); this.ticketProjects.clear(); this.dependents.clear();
          this.snapshots.clear(); // Revoked access and disconnected streams cannot keep a trusted inventory.
          await reader?.cancel().catch(() => {});
          if (wasConnected && !signal.aborted) onChange();
        }
      }
      if (signal.aborted) break;
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
        const timer = setTimeout(finish, backoff); signal.addEventListener('abort', finish, { once: true });
        if (signal.aborted) finish();
      });
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
  async close() { this.abort.abort(); await this.subscription; await Promise.allSettled([...this.projectStreams.values()].map(p => p.done)); this.projectStreams.clear(); this.snapshots.clear(); this.tasksById.clear(); this.relationCache.clear(); }
}

export const openKanvil = (config: KanvilConfig, mappings: Pick<Project, 'trackerProjectId' | 'trackerWorkspaceId'>[] = []): Tracker => new Kanvil(config, mappings);
export function kanvilRules(config: KanvilConfig): TrackerRules {
  const base = config.url.replace(/\/$/, '');
  return {
    header: project => `Kanvil workspace: ${project.trackerWorkspaceId ?? config.workspaceId}\nKanvil project: ${project.trackerProjectId}\n`,
    ticketUrl: (projectId, ticketId) => `${base}/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}`,
    epicUrl: (workspaceId, epicId) => `${base}/workspaces/${encodeURIComponent(workspaceId)}/epics/${encodeURIComponent(epicId)}`,
    readiness: 'Forge uses native automationReady and holdReason for readiness; no sf label is required, even if an older workflow mentions it.',
    delivery: 'Use Kanvil native ticket fields and tools. Verify the live ticket, dependency relations, parentId/children, branches, PRs, acceptance criteria and server readiness before editing. Preserve native automationReady, holdReason, difficulty and scopes alongside labels. Use expectedVersion and a stable requestId for every write. If Kanvil reports an existing claim or recovery requirement, stop and report it; never take over another worker. Claim each eligible implementation ticket before editing. Hold and renew that claim through validation and completion, then release it using the same worker credential.',
    investigate: 'Correct verified stale tracker metadata only if the normal Kanvil ownership and workflow rules allow it.',
  };
}
