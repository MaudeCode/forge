import { z } from 'zod';
import { threadSchema, humanRequest, projectRuns, checksRunning, ORPHANED_RUN_GRACE_MINUTES, type Thread } from './run.ts';
import { readContext, waitFor, readAll, readPhase, type ReadContext } from '../read-context.ts';

// The client owns the connection and the lifetime of shared reads. Authentication returns
// the current credential generation so readers can discard results across a rotation.
export interface ProjectionReads {
  persistent: boolean;
  lifetime: ReadContext;
  request(path: string): Promise<unknown>;
  authenticate(verify?: boolean): number;
  isLive(epoch: number): boolean;
}

const shellSchema = z.object({ threads: z.array(threadSchema), archivedThreads: z.array(threadSchema).default([]), projects: z.array(z.object({ id: z.string(), title: z.string(), workspaceRoot: z.string() }).passthrough()) });
type Shell = z.infer<typeof shellSchema>;

export function projectSnapshot(shell: Shell, threads: readonly Thread[] = shell.threads) {
  return { runs: projectRuns(threads), projects: shell.projects };
}

// Wire values are JSON. Freeze each new node once, retaining already-frozen entities
// across shell versions so readers can share them without copying the global state.
export function immutableProjection<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutableProjection(child);
    Object.freeze(value);
  }
  return value;
}

// The thread fields admission classifies jobs, slots and owner activity by. Message content, token counts, updatedAt and
// latestUserMessageAt move with every streamed event and stay out: the idle-window deadline and recheck interval cover time.
const admissionThread = (t: Thread) => [t.id, t.projectId, t.title, t.branch, t.worktreePath, t.providerInstanceId, t.modelSelection.instanceId, t.modelSelection.model,
  t.archivedAt, t.deletedAt ?? null, t.status, t.activeRunId, t.latestRunCompletedAt ?? null, t.pendingRuntimeRequest && [t.pendingRuntimeRequest.kind, t.pendingRuntimeRequest.createdAt],
  t.pendingBackgroundTasks.map(task => [task.taskId, task.kind, task.childThreadId ?? null]), t.pullRequests.map(pr => [pr.url, pr.source, pr.watch != null, checksRunning(pr)]),
  t.lineage?.parentThreadId ?? null, t.lineage?.relationshipToParent ?? null, t.settledOverride, t.pinnedAt ?? null, t.autoSettleDisabledAt ?? null, !!t.orphanedRun, t.activeProviderThreadId ?? null];

export class ShellProjection {
  private readonly reads: ProjectionReads;
  private readonly orphanVerdicts = new Map<string, boolean>();
  private shellEpoch = 0;
  // Admission rows of the live shell, keyed `location:threadId`, and its project list; the counter moves only when one differs.
  private admissionRows = new Map<string, string>();
  private admissionProjects = '';
  private admissionCount = 0;
  private readonly inventories = new WeakMap<Shell, readonly Thread[]>();
  private readonly orphanThreads = new WeakMap<Thread, Thread>();
  private shellView?: { archiveComplete: boolean; epoch: number; sequence: number; value: Shell; overlay?: Shell };
  private orphanProbe?: Promise<void>;
  onChange?: (item: unknown) => void;
  private shellRead?: { at: number; epoch: number; fresh: boolean; settled: boolean; pending: ReturnType<ShellProjection['readShell']> };

  constructor(reads: ProjectionReads) { this.reads = reads; }

  get pendingProbe() { return this.orphanProbe; }
  get revision() { return [this.shellEpoch, this.shellView?.epoch, this.shellView?.sequence]; }
  reset() {
    this.shellView = undefined;
    this.shellRead = undefined;
    this.shellEpoch++;
    this.orphanVerdicts.clear();
  }
  disconnected(epoch: number) { if (this.shellView?.epoch === epoch) this.shellView = undefined; }
  providersChanged() { this.admissionCount++; }
  invalidateShell(applied = false) {
    this.shellEpoch++;
    if (!applied && this.shellView) this.shellView.archiveComplete = false;
  }
  admissionRevision() {
    const view = this.shellView;
    if (!view || !this.reads.isLive(view.epoch)) return;
    this.probeOrphans(view.value.threads);
    // The epoch keeps a reconnect from repeating an earlier connection's revision.
    return `${view.epoch}:${this.admissionCount}`;
  }
  // Like peekShell, only an active thread carries its orphan verdict.
  private admissionRow(location: 'active' | 'archive', t: Thread) {
    return JSON.stringify(admissionThread(location === 'active' && this.orphanVerdicts.get(`${t.id}:${t.updatedAt}`) ? { ...t, orphanedRun: true } : t));
  }
  private trackRow(key: string, row: string | undefined) {
    if (this.admissionRows.get(key) === row) return;
    if (row === undefined) this.admissionRows.delete(key); else this.admissionRows.set(key, row);
    this.admissionCount++;
  }
  private trackThread(id: string, location?: 'active' | 'archive', thread?: Thread) {
    this.trackRow(`active:${id}`, location === 'active' ? this.admissionRow('active', thread!) : undefined);
    this.trackRow(`archive:${id}`, location === 'archive' ? this.admissionRow('archive', thread!) : undefined);
  }
  private trackProjects(projects: Shell['projects']) {
    const next = JSON.stringify(projects.map(p => [p.id, p.title, p.workspaceRoot]).sort());
    if (next !== this.admissionProjects) { this.admissionProjects = next; this.admissionCount++; }
  }
  // A snapshot rebuilds every row and counts a change only when its admission content differs.
  private trackShell(value: Shell) {
    const rows = new Map<string, string>();
    for (const t of value.threads) rows.set(`active:${t.id}`, this.admissionRow('active', t));
    for (const t of value.archivedThreads) rows.set(`archive:${t.id}`, this.admissionRow('archive', t));
    if (rows.size !== this.admissionRows.size || [...rows].some(([key, row]) => this.admissionRows.get(key) !== row)) { this.admissionRows = rows; this.admissionCount++; }
    this.trackProjects(value.projects);
  }
  // An orphan verdict changed: re-derive the live active thread it describes.
  private trackVerdict(key: string) {
    if (this.shellView) this.shellView.overlay = undefined;
    for (const t of this.shellView?.value.threads ?? []) if (`${t.id}:${t.updatedAt}` === key) this.trackRow(`active:${t.id}`, this.admissionRow('active', t));
  }

  inventorySnapshot() {
    const live = this.shellView?.archiveComplete ? this.peekShell() : undefined;
    if (!live) return;
    let threads = this.inventories.get(live);
    if (!threads) {
      threads = Object.freeze(this.withArchive(live));
      this.inventories.set(live, threads);
    }
    return projectSnapshot(live, threads);
  }
  async projects() { return z.object({ projects: shellSchema.shape.projects }).parse(await this.reads.request('/api/orchestration/shell')).projects; }

  async shell(includeArchived = false, fresh = false): Promise<Shell> {
    const live = !includeArchived ? this.peekShell(fresh) : undefined;
    if (live) return live;
    const generation = this.reads.persistent ? this.reads.authenticate() : undefined;
    let entry = this.shellRead;
    if (!entry || entry.epoch !== this.shellEpoch || (!this.reads.persistent && entry.settled) || (fresh ? entry.settled || !entry.fresh || entry.at < (readContext()?.startedAt ?? Date.now()) : entry.settled && Date.now() - entry.at > 1000)) {
      const pending = this.reads.lifetime.run(() => this.readShell());
      entry = { at: Date.now(), epoch: this.shellEpoch, fresh, settled: false, pending }; this.shellRead = entry;
      const owned = entry;
      void pending.then(() => { owned.settled = true; }, () => { if (this.shellRead === owned) this.shellRead = undefined; });
    }
    const pending = entry.pending;
    // Every caller shares this frozen reading, like the live view; the archived merge builds its own list.
    const shell = await readPhase('t3.shell', signal => waitFor(pending, signal));
    if (this.reads.persistent && generation !== this.reads.authenticate()) return this.shell(includeArchived, fresh);
    if (!includeArchived) return shell;
    return { ...shell, threads: this.withArchive(shell) };
  }
  private withArchive(shell: Shell) {
    const active = new Set(shell.threads.map(thread => thread.id));
    return [...shell.threads, ...shell.archivedThreads.filter(thread => !active.has(thread.id))];
  }
  peekShell(verify = false) {
    if (!this.reads.persistent) return;
    this.reads.authenticate(verify);
    const view = this.shellView;
    if (!view || !this.reads.isLive(view.epoch)) return;
    this.probeOrphans(view.value.threads);
    if (view.overlay) return view.overlay;
    let threads: Thread[] | undefined;
    for (const [index, thread] of view.value.threads.entries()) {
      if (!this.orphanVerdicts.get(`${thread.id}:${thread.updatedAt}`)) continue;
      let orphan = this.orphanThreads.get(thread);
      if (!orphan) {
        orphan = immutableProjection({ ...thread, orphanedRun: true });
        this.orphanThreads.set(thread, orphan);
      }
      (threads ??= [...view.value.threads])[index] = orphan;
    }
    return view.overlay = threads ? immutableProjection({ ...view.value, threads }) : view.value;
  }
  private async readShell() {
    const shell = shellSchema.parse(await this.reads.request('/api/orchestration/shell'));
    const candidates = new Set<string>();
    // Probe concurrently so slow reads cost one request timeout, not one per stale thread.
    await readAll(shell.threads.map(async t => {
      if (t.activeRunId == null || (t.pendingRuntimeRequest != null && humanRequest(t.pendingRuntimeRequest.kind)) || Date.now() - Date.parse(t.updatedAt) < ORPHANED_RUN_GRACE_MINUTES * 60_000) return;
      const key = `${t.id}:${t.updatedAt}`;
      candidates.add(key);
      if (!this.orphanVerdicts.has(key)) {
        const verdict = await this.orphaned(t);
        if (verdict !== undefined) { this.orphanVerdicts.set(key, verdict); this.trackVerdict(key); }
        else if (!this.reads.persistent) this.shellRead = undefined;
      }
      if (this.orphanVerdicts.get(key)) t.orphanedRun = true;
    }));
    for (const key of this.orphanVerdicts.keys()) if (!candidates.has(key)) { this.orphanVerdicts.delete(key); this.trackVerdict(key); }
    return immutableProjection(shell);
  }
  private probeOrphans(threads: Thread[]) {
    if (this.orphanProbe) return;
    const candidates = threads.filter(thread => thread.activeRunId != null && !(thread.pendingRuntimeRequest && humanRequest(thread.pendingRuntimeRequest.kind)) && Date.now() - Date.parse(thread.updatedAt) >= ORPHANED_RUN_GRACE_MINUTES * 60_000 && !this.orphanVerdicts.has(`${thread.id}:${thread.updatedAt}`));
    if (!candidates.length) return;
    this.orphanProbe = this.reads.lifetime.run(async () => {
      let changed = false;
      for (let at = 0; at < candidates.length; at += 6) {
        this.reads.lifetime.check();
        await readAll(candidates.slice(at, at + 6).map(async thread => {
          const verdict = await this.orphaned(thread);
          if (verdict !== undefined && this.shellView?.value.threads.some(current => current.id === thread.id && current.updatedAt === thread.updatedAt)) {
            this.orphanVerdicts.set(`${thread.id}:${thread.updatedAt}`, verdict); this.trackVerdict(`${thread.id}:${thread.updatedAt}`); changed ||= verdict;
          }
        }));
      }
      if (changed) this.onChange?.({ kind: 'runtime.probed' });
    }).catch(() => {}).finally(() => { this.orphanProbe = undefined; });
  }
  applyShell(item: unknown, epoch: number) {
    if (!this.reads.isLive(epoch)) return;
    const event = z.object({ kind: z.string() }).passthrough().parse(item);
    if (event.kind === 'synchronized') return;
    if (event.kind === 'snapshot') {
      const value = shellSchema.extend({ snapshotSequence: z.number().int().nonnegative() }).parse(event.snapshot);
      if (event.resolvedRepositoryIdentityRoots !== undefined) {
        const roots = z.array(z.string()).parse(event.resolvedRepositoryIdentityRoots), view = this.shellView;
        // Native enrichment is a marked, partial project snapshot, not a new shell.
        // Its high-water mark cannot skip application events still arriving on the feed.
        if (view?.epoch === epoch && value.snapshotSequence >= view.sequence) {
          const enriched = new Map(value.projects.filter(project => roots.includes(project.workspaceRoot)).map(project => [project.id, project]));
          const projects = view.value.projects.map(current => {
            const project = enriched.get(current.id);
            return project?.workspaceRoot === current.workspaceRoot ? project : current;
          });
          view.value = immutableProjection({ ...view.value, projects });
          view.overlay = undefined;
          this.trackProjects(projects);
        }
        return;
      }
      if (!this.shellView || this.shellView.epoch !== epoch || value.snapshotSequence >= this.shellView.sequence) {
        const archiveComplete = Array.isArray(Reflect.get(event.snapshot as object, 'archivedThreads'));
        this.shellView = { archiveComplete, epoch, sequence: value.snapshotSequence, value: immutableProjection(value) };
        this.trackShell(value);
      }
      return;
    }
    const sequence = z.number().int().nonnegative().parse(event.sequence), view = this.shellView;
    if (!view || view.epoch !== epoch) return;
    if (sequence < view.sequence) return;
    if (sequence > view.sequence + 1) view.archiveComplete = false;
    const next = { ...view.value };
    if (event.kind === 'thread.updated' || event.kind === 'thread.removed') {
      const thread = event.kind === 'thread.updated' ? threadSchema.parse(event.thread) : undefined;
      const id = thread ? thread.id : z.string().parse(event.threadId);
      const location = thread ? z.enum(['active', 'archive']).parse(event.location) : undefined;
      // Admission already indexes both locations. Copy only a list we remove from or append to.
      if (location === 'active' || this.admissionRows.has('active:' + id)) next.threads = next.threads.filter(t => t.id !== id);
      if (location === 'archive' || this.admissionRows.has('archive:' + id)) next.archivedThreads = next.archivedThreads.filter(t => t.id !== id);
      if (thread) (location === 'active' ? next.threads : next.archivedThreads).push(thread);
      this.trackThread(id, location, thread);
    } else if (event.kind === 'project.updated') {
      const project = shellSchema.shape.projects.element.parse(event.project); next.projects = [...next.projects.filter(current => current.id !== project.id), project];
      this.trackProjects(next.projects);
    } else if (event.kind === 'project.removed') {
      const id = z.string().parse(event.projectId); next.projects = next.projects.filter(project => project.id !== id); next.threads = next.threads.filter(thread => thread.projectId !== id); next.archivedThreads = next.archivedThreads.filter(thread => thread.projectId !== id);
      this.trackShell(next);
    } else { this.shellView = undefined; throw new Error('Unsupported T3 shell stream event'); }
    view.sequence = sequence; view.value = immutableProjection(next); view.overlay = undefined;
  }
  /** T3 can leave a run active after its provider session stopped. Any doubt keeps the run executing. */
  private async orphaned(t: Thread): Promise<boolean | undefined> {
    try {
      const { projection } = z.object({ projection: z.object({
        runs: z.array(z.object({ id: z.string(), status: z.string() }).passthrough()),
        providerSessions: z.array(z.object({ status: z.string() }).passthrough()),
      }).passthrough() }).parse(await this.reads.request(`/api/orchestration/threads/${encodeURIComponent(t.id)}/bounded`));
      const run = projection.runs.find(r => r.id === t.activeRunId);
      return !!run && ['preparing', 'starting', 'running', 'waiting'].includes(run.status) &&
        projection.providerSessions.length > 0 && projection.providerSessions.every(s => ['stopped', 'error'].includes(s.status));
    } catch { return undefined; }
  }
}
