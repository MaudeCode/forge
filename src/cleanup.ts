import { immutableProjection } from './read-cache.ts';
import { CLEANUP_CODES, cleanupMatches, cleanupOutcomePresentation, cleanupTextCode, firstCleanupCode, projectCleanupResults, type CleanupNext, type CleanupReasonCode } from '../web/lib/format.js';
import { backgroundCheckpoint, backgroundRead, readContext } from './read-context.ts';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { resolve, basename, sep } from 'node:path';
import { z } from 'zod';
import type { Config } from './config.ts';
import type { Runtime, RuntimeRun } from './runtime.ts';
import type { CleanupAction } from './store-types.ts';
import type { Tracker } from './tracker.ts';
import { assignedBranch, cleanupActionPending, cleanupTargetResolved, type Store, type Job } from './store.ts';
import { subagentDescendants } from './policy.ts';
import { log, safeError } from './log.ts';
import { jobProject, ticketClosed, verifyCleanupHead, verifyReleasedWorkspaceHead, verifyCompletionReport, readCompletionReport } from './completion.ts';
import { timingPath } from './time-report.ts';
import { git, dirtyEntries, canonicalPath, canonicalPaths, processInWorkspace, cleanupCodeOf, cleanupError, inspectWorkspace, worktrees, freeBytes, filesystemSpace, processWorkspaces, reapOrphans, usesWorkspace, removeWorkspace } from './workspace.ts';

const target = { projectId: z.string().min(1).max(200), path: z.string().startsWith('/').max(4096) };
export const cleanupRequestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('inventory'), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(50), query: z.string().max(500).optional(), repository: z.string().max(4096).optional(), ownership: z.string().max(40).optional(), state: z.string().max(40).optional(), view: z.enum(['overview', 'present', 'blocked', 'inuse', 'retained', 'ready', 'attention', 'retrying', 'protected', 'gone', 'missing', 'removed']).optional(), refresh: z.boolean().optional(), sort: z.enum(['action', 'path', 'branch', 'repository', 'attempt', 'size']).optional(), inspectionId: z.uuid().optional() }).strict(),
  z.object({ type: z.literal('inspect'), ...target, size: z.boolean().default(false), inspectionId: z.uuid().optional() }).strict(),
  z.object({ type: z.literal('review'), ...target, inspectionId: z.uuid().optional() }).strict(),
  z.object({ type: z.enum(['retry', 'remove']), id: z.uuid(), targets: z.array(z.object({ ...target, fingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict()).min(1).max(20), reason: z.string().trim().min(1).max(800) }).strict(),
  z.object({ type: z.literal('force'), id: z.uuid(), reviewId: z.uuid(), confirmation: z.string().max(4096), reason: z.string().trim().min(1).max(800) }).strict(),
]);
export type CleanupRequest = z.infer<typeof cleanupRequestSchema>;
export type { CleanupAction } from './store-types.ts';
// `idleMs` is automatic maintenance's retention: the executor enforces it on its own fresh readings.
type Boundary = { processes?: typeof processWorkspaces; signal?: AbortSignal; idleMs?: number };
// T3 leaves idle setup shells open in worktrees; removal closes them and looks again.
// Idle setup shells and orphaned daemons are the only blockers cleanup clears itself; every other refusal stands.
const onlyLeftovers = (detail: { terminals: { status: string; hasRunningSubprocess: boolean }[]; processCount: number | null; checks: { name: string; state: string }[] }) =>
  (detail.terminals.length > 0 || !!detail.processCount) && detail.terminals.every(t => t.status === 'running' && !t.hasRunningSubprocess) &&
  !detail.checks.some(check => check.state !== 'pass' && !['Terminals', 'Process working directories'].includes(check.name));
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const jobPaths = (job: Job) => [job.workspaceCleanup?.path, job.dismissedWorktreePath, job.thread?.worktreePath].filter((p): p is string => !!p);
// Ownership compares the launch command, which only a read by ID returns.
const jobIdentity = (store: Store, id: string) => { const j = store.job(id); return j && [j.id, j.projectId, j.threadId, j.state, j.createdAt, j.completedAt, j.dismissedAt, j.resumedAt, j.command, j.workspaceCleanup, j.workspaceCleanedAt, j.prUrls, j.reportPath,
  existsSync(j.reportPath) ? digest(readFileSync(j.reportPath, 'utf8')) : null]; };
// The code of a job's recorded cleanup error; jobs saved before codes are read by their text.
const jobCleanupCode = (j: Pick<Job, 'workspaceCleanupError' | 'workspaceCleanupCode'>) => j.workspaceCleanupError ? j.workspaceCleanupCode ?? cleanupTextCode(j.workspaceCleanupError) : undefined;
const publicJob = (j: Omit<Job, 'command'>) => ({ id: j.id, taskId: j.taskId, ticketKey: j.ticketKey, projectId: j.projectId, threadId: j.threadId, state: j.state,
  title: j.thread?.title, completedAt: j.completedAt, resumedAt: j.resumedAt, prUrls: j.prUrls, workspaceCleanedAt: j.workspaceCleanedAt,
  stage: j.workspaceCleanedAt ? 'complete' : j.workspaceCleanup ? 'detached / removal pending' : 'verification / detach pending',
  error: j.workspaceCleanupError ? safeError(j.workspaceCleanupError) : undefined, errorCode: jobCleanupCode(j), lastAttempt: j.workspaceCleanupAttemptedAt ?? j.workspaceCleanupBlockedAt,
  nextRetry: j.workspaceCleanupBlockedAt ? new Date(Date.parse(j.workspaceCleanupBlockedAt) + 15 * 60_000).toISOString() : null,
});
const threadIdentity = (t: RuntimeRun) => ({ id: t.id, projectId: t.projectId, worktreePath: t.worktreePath, branch: t.branch, status: t.status,
  hasActiveRun: t.hasActiveRun, hasQueuedWork: t.hasQueuedWork, updatedAt: t.updatedAt, latestUserMessageAt: t.latestUserMessageAt, latestRunCompletedAt: t.latestRunCompletedAt,
  pending: t.pendingInput ? { kind: t.pendingInput.kind, createdAt: t.pendingInput.createdAt } : null, background: t.backgroundWork.map(b => ({ id: b.id, kind: b.kind })), parent: t.parent, orphaned: t.orphaned });
const projectFor = (c: Config, id: string) => { const p = c.projects.find(p => p.trackerProjectId === id); if (!p) throw cleanupError('check-failed', 'Repository is not configured'); return p; };

async function verifyDetachedOwners(runtime: Runtime, bindings: ReturnType<typeof threadIdentity>[]) {
  const shell = await runtime.snapshot(true);
  for (const binding of bindings) {
    const thread = shell.runs.find(t => t.id === binding.id);
    if (!thread || thread.projectId !== binding.projectId || thread.worktreePath !== null || thread.branch !== null || thread.status !== binding.status || thread.hasActiveRun || thread.pendingInput || thread.backgroundWork.length || thread.latestUserMessageAt !== binding.latestUserMessageAt || thread.latestRunCompletedAt !== binding.latestRunCompletedAt || subagentDescendants(shell.runs, thread.id).some(t => !bindings.some(b => b.id === t.id))) throw cleanupError('check-failed', 'Detached owner or subagent changed before removal');
    await runtime.verifyIdle(thread);
  }
}

export async function inspectCleanup(c: Config, store: Store, runtime: Runtime, tracker: Tracker, input: { projectId: string; path: string; size?: boolean; policy?: "unused" }, boundary: Boundary = {}) {
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...boundary.signal ? [boundary.signal] : []]);
  const project = projectFor(c, input.projectId), checkedAt = new Date().toISOString();
  const checks: { name: string; state: 'pass' | 'blocked' | 'unknown'; override: boolean; detail: string; code?: CleanupReasonCode; checkedAt: string }[] = [];
  const check = async (name: string, override: boolean, run: () => Promise<string> | string) => {
    signal.throwIfAborted();
    try { const detail = await run(); checks.push({ name, state: 'pass', override, detail, checkedAt: new Date().toISOString() }); }
    catch (e) { const detail = safeError(e); checks.push({ name, state: e instanceof z.ZodError ? 'unknown' : 'blocked', override, detail, code: cleanupCodeOf(e, detail), checkedAt: new Date().toISOString() }); }
  };
  let workspace: Awaited<ReturnType<typeof inspectWorkspace>> | null = null;
  // A recorded Forge assignment is the evidence that lets a leftover directory (no .git link) count as removable.
  const canonical = canonicalPaths(), targetPath = canonical(input.path);
  const recorded = store.workspaceJobIds(new Set([targetPath]), canonical);
  const uses = (cwd: string, path: string) => usesWorkspace(cwd, path, undefined, canonical);
  await check('Repository and worktree identity', false, async () => {
    workspace = await inspectWorkspace(project.repoPath, input.path, !!input.size, signal, recorded.length > 0);
    if ((workspace.present || workspace.registered) && !workspace.removable) throw cleanupError('check-failed', 'Preserve primary, locked or unregistered checkout');
    return workspace.present ? 'Registered worktree belongs to the configured repository' : workspace.registered ? 'Directory absent; stale Git registration remains' : 'Directory and Git registration absent';
  });
  // Separate locals keep narrowed types across asynchronous check callbacks.
  const physical = workspace as Awaited<ReturnType<typeof inspectWorkspace>> | null;
  const path = physical?.path ?? resolve(input.path);
  let threads: readonly RuntimeRun[] = [], owners: RuntimeRun[] = [], shellKnown = false, projections: string[] = [];
  await check('Live ownership and activity', false, async () => {
    const shell = await runtime.snapshot(true); threads = shell.runs; shellKnown = true;
    const configured = shell.projects.find(p => p.id === project.runtimeProjectId);
    if (!configured || canonical(configured.workspaceRoot) !== canonical(project.repoPath)) throw cleanupError('check-failed', 'T3 project repository mapping is unknown or changed');
    const bound = threads.filter(t => t.worktreePath && (uses(t.worktreePath, path) || uses(path, canonical(t.worktreePath))));
    owners = [...new Map(bound.flatMap(t => [t, ...subagentDescendants(threads, t.id)]).map(t => [t.id, t])).values()];
    for (const t of owners) {
      signal.throwIfAborted();
      if (t.worktreePath && canonical(t.worktreePath) !== path) throw cleanupError('check-failed', 'Overlapping binding uses a different workspace identity');
      if (t.projectId !== project.runtimeProjectId) throw cleanupError('check-failed', 'Worktree is bound to another project');
      if (t.hasActiveRun || t.pendingInput || t.orphaned || t.hasQueuedWork || t.backgroundWork.length) throw cleanupError('in-use', `Thread ${t.id} has active or pending work`);
      projections.push(await runtime.verifyIdle(t));
    }
    return owners.length ? `${owners.length} idle bindings and subagents verified` : 'No live T3 binding';
  });
  const pathIds = path === targetPath ? recorded : store.workspaceJobIds(new Set([path]), canonical);
  const jobs = store.jobsByIds([...pathIds, ...store.jobIdsForThreads(owners.map(t => t.id))]);
  await check('Forge activity', false, () => {
    if (!shellKnown) throw cleanupError('check-failed', 'T3 ownership is unknown');
    if (c.stateDir && uses(c.stateDir, path)) throw cleanupError('check-failed', 'Preserve Forge state and completion reports');
    if (c.projects.some(p => uses(p.repoPath, path))) throw cleanupError('check-failed', 'Preserve configured repository checkouts');
    for (const job of jobs) {
      if ([job.reportPath, timingPath(job)].some(report => uses(report, path))) throw cleanupError('check-failed', 'A completion report is stored inside this worktree; preserve it before removal');
      if (!['complete', 'dismissed'].includes(job.state)) throw cleanupError('check-failed', `Job ${job.id} is ${job.state}`);
    }
    return `${jobs.length} historical jobs, none active`;
  });
  // A thread resumed after its run finished may be idle between turns; the operator can override that, live activity never.
  await check('Resumed after completion', true, () => {
    if (!shellKnown) throw cleanupError('check-failed', 'T3 ownership is unknown');
    for (const job of jobs) {
      const t = threads.find(t => t.id === job.threadId), finishedAt = job.completedAt ?? job.dismissedAt;
      if (finishedAt && [job.resumedAt, t?.latestUserMessageAt, t?.latestRunCompletedAt].some(at => Date.parse(at ?? '') > Date.parse(finishedAt))) throw cleanupError('resumed', `Job ${job.id} resumed after completion`);
    }
    return 'No thread resumed after its run finished';
  });
  let terminals: { threadId: string; terminalId: string; status: string; hasRunningSubprocess: boolean }[] = [];
  await check('Terminals', false, async () => {
    const all = await runtime.terminals();
    if (all.some(t => ['starting', 'running'].includes(t.status) && !t.cwd)) throw cleanupError('in-use', 'A live terminal has an unknown working directory');
    terminals = all.filter(t => (t.status === 'running' || t.status === 'starting') && (uses(t.cwd, path) || (!!t.worktreePath && uses(t.worktreePath, path)) || owners.some(o => o.id === t.threadId))).map(t => ({ threadId: t.threadId, terminalId: t.terminalId, status: t.status, hasRunningSubprocess: t.hasRunningSubprocess }));
    if (terminals.length) throw cleanupError('in-use', 'Open T3 terminals retain this workspace; close idle terminals or retry normal maintenance first');
    return 'No open terminals use this workspace';
  });
  let processes: string[] = [], processKnown = false;
  await check('Process working directories', false, async () => {
    processes = (await (boundary.processes ?? processWorkspaces)(signal)).filter(processInWorkspace(path, canonical));
    processKnown = true;
    if (processes.length) throw cleanupError('in-use', 'A running process is using the worktree');
    return 'No process working directory uses this worktree';
  });
  await check('Contents', true, () => {
    if (!physical) throw cleanupError('check-failed', 'Contents unknown');
    if (physical.tracked || physical.untracked) throw cleanupError('local-changes', `${physical.tracked} tracked changes, ${physical.untracked} untracked files will be lost`);
    if (physical.leftover) return 'Leftover directory of a removed worktree; nothing in it is work';
    return [physical.deleted ? `${physical.deleted} deleted tracked files are recoverable from the commit` : '', physical.ignored ? `${physical.ignored} ignored entries remain; normal cleanup deletes ignored files` : ''].filter(Boolean).join('; ') || 'No tracked, untracked or ignored changes';
  });
  let reports: { jobId: string; status: string; reason: string; prUrls: string[] }[] = [];
  await check(input.policy === 'unused' ? 'Merged HEAD' : 'Verified completion and merged HEAD', true, async () => {
    if (input.policy === 'unused') {
      if (!physical || !shellKnown) throw cleanupError('check-failed', 'Worktree or live ownership is unknown');
      if (!physical.present && !physical.registered) return 'Already absent; no worktree remains to delete';
      if (physical.leftover) return 'Leftover directory of a removed worktree; no HEAD to merge';
      const release = await verifyReleasedWorkspaceHead(project, physical.head, signal);
      return `Workspace HEAD is merged into the remote release branch at ${release}`;
    }
    if (!physical || !shellKnown || jobs.length !== 1 || owners.some(t => t.id !== jobs[0].threadId && !subagentDescendants(threads, jobs[0].threadId).some(s => s.id === t.id))) throw cleanupError('check-incomplete', 'Completion ownership is missing or shared');
    const job = jobs[0], thread = threads.find(t => t.id === job.threadId);
    if (!thread) throw cleanupError('check-incomplete', 'Completion thread is unavailable');
    if (existsSync(job.reportPath)) {
      const report = readCompletionReport(job);
      if (report.status === 'awaiting-human') throw cleanupError('check-failed', 'Completion is awaiting human input');
      await verifyCompletionReport(c, tracker, job, thread, report);
      reports.push({ jobId: job.id, status: report.status, reason: safeError(report.reason), prUrls: report.prUrls });
    } else throw cleanupError('check-incomplete', 'Completion report is missing');
    const head = await verifyCleanupHead(c, store, tracker, job, threads, physical.branch, path);
    if (head !== physical.head) throw cleanupError('check-failed', 'Workspace HEAD differs from verified merged HEAD');
    return 'Completion, tracker and merged HEAD verified';
  });
  signal.throwIfAborted();
  const hard = checks.filter(c => !c.override && c.state !== 'pass'), overridden = checks.filter(c => c.override && c.state !== 'pass').map(c => `${c.name}: ${c.detail}`);
  const fingerprint = digest([project, physical?.fingerprint, owners.map(threadIdentity), projections, jobs.map(j => jobIdentity(store, j.id)), checks.map(c => [c.name, c.state, c.override, c.detail])]);
  const actions = store.cleanupActions().filter(a => a.targets.some(t => t.projectId === input.projectId && canonical(t.path) === path));
  return { projectId: input.projectId, repository: project.repoPath, path, checkedAt, workspace: physical && { ...physical, status: undefined },
    checks, ownership: !shellKnown ? 'unknown' : jobs.length > 1 || owners.length > 1 ? 'shared' : jobs.length ? 'factory' : owners.length ? 't3-only' : 'orphan',
    jobs: jobs.map(publicJob), bindings: owners.map(threadIdentity), terminals, processCount: processKnown ? processes.length : null, reports, actions,
    state: hard.length ? 'blocked' : !physical?.present ? physical?.registered ? 'stale-registration' : 'missing' : overridden.length ? 'blocked' : 'eligible',
    forceAllowed: !hard.length && !!physical?.removable, overridden, fingerprint,
    size: { state: input.size && !physical ? 'error' : physical?.bytes == null ? 'unknown' : 'known', bytes: physical?.bytes ?? null, checkedAt: input.size ? checkedAt : null },
  };
}

// Job cannot represent a Git-only worktree; this row joins physical identity with optional owners.
interface CleanupInventoryItem {
  projectId: string; repository: string; path: string; branch: string; head: string; present: boolean; registered: boolean;
  ownership: string; state: string; checkedAt: string; lastAttempt: string | null; jobs: ReturnType<typeof publicJob>[]; bindings: ReturnType<typeof threadIdentity>[];
  size: { state: string; bytes: number | null; checkedAt?: string | null };
  next?: ReturnType<typeof cleanupPresentation>;
  lastOutcome?: CleanupAction['outcomes'][number] & { actionId: string; updatedAt: string };
}

// The same projection owns grouping, the reason and the next action; inventory never claims a fresh safety verdict.
export function cleanupPresentation(item: Pick<CleanupInventoryItem, 'state' | 'present' | 'ownership' | 'jobs' | 'bindings' | 'lastOutcome' | 'checkedAt'>, terminalReadable?: boolean): CleanupNext {
  const next = (group: CleanupNext['group'], reason: string, action: CleanupNext['action']): CleanupNext => ({ group, reason, action });
  const failed = item.jobs.find(j => j.error), code = failed && (failed.errorCode ?? cleanupTextCode(failed.error!));
  if (item.state === 'primary') return next('protected', 'Primary checkout', 'none');
  if (!item.present) return next('gone', item.state === 'complete' ? 'Directory and Git registration removed' : item.state === 'stale-registration' ? 'Directory gone; Git registration remains' : 'Directory gone; cleanup not verified', item.state === 'complete' ? 'none' : 'inspect');
  if (item.state === 'active' || code === 'in-use') return { ...CLEANUP_CODES['in-use'].row, ...item.bindings.length || item.jobs.some(j => j.threadId) ? {} : { action: 'none' } };
  if (item.ownership === 'unknown') return next('attention', 'T3 ownership could not be verified', 'inspect');
  if (item.lastOutcome?.state === 'confirmed' && Date.parse(item.lastOutcome.updatedAt) <= Date.parse(item.checkedAt)) return next('attention', 'A reported removal still has a directory; inspect its current identity', 'inspect');
  const recordedOutcome = cleanupOutcomePresentation(item.lastOutcome);
  if (recordedOutcome) return recordedOutcome;
  if (code === 'command-stopping') return CLEANUP_CODES[code].row;
  if (!item.jobs.length) return next('ready', item.bindings.length ? 'Idle T3 worktree; merge and local changes will be checked' : 'No active binding; merge and local changes will be checked', 'remove');
  if (item.jobs.length !== 1 || item.ownership === 'shared') return next('ready', 'Recorded owners are idle; merge and local changes will be checked', 'remove');
  if (code === 'terminal-access' && terminalReadable !== undefined) return terminalReadable ? next('ready', 'Terminal access is restored; cleanup can be retried', 'remove') : next('attention', 'T3 terminal visibility could not be verified', 'inspect');
  if (code) return CLEANUP_CODES[code].row;
  if (item.state === 'blocked') return next('attention', 'Last removal result is not confirmed', 'inspect');
  return next('ready', 'Finished run · no recorded cleanup blocker', 'remove');
}
export function compareCleanupItems(a: CleanupInventoryItem, b: CleanupInventoryItem) {
  const x = a.next ?? cleanupPresentation(a), y = b.next ?? cleanupPresentation(b);
  const order = ['ready', 'attention', 'retrying', 'protected', 'gone'];
  const age = (i: CleanupInventoryItem) => i.jobs.map(j => j.completedAt ?? '').filter(Boolean).sort()[0] ?? i.bindings.map(t => t.updatedAt).sort()[0] ?? i.lastAttempt ?? '';
  return order.indexOf(x.group) - order.indexOf(y.group) || (x.group === 'attention' ? x.reason.localeCompare(y.reason) : 0) || age(a).localeCompare(age(b)) || a.path.localeCompare(b.path);
}

// Recheck a recorded permission failure once per inventory, without changing its historical job result.
export async function cleanupTerminalAccess(runtime: Runtime, recorded: (CleanupReasonCode | undefined)[]) {
  if (!recorded.includes('terminal-access')) return null;
  try { await runtime.terminals(); return { state: 'available' as const, checkedAt: new Date().toISOString() }; }
  catch (error) { return { state: 'unavailable' as const, checkedAt: new Date().toISOString(), message: safeError(error) }; }
}

async function discoverCleanupInventory(c: Config, store: Store, runtime: Runtime, signal?: AbortSignal) {
  const physical = new Map<string, { registered: Awaited<ReturnType<typeof worktrees>>; space: Awaited<ReturnType<typeof filesystemSpace>>; error?: string }>();
  const data = await scanCleanupInventory(c, store, runtime, physical, signal);
  if (!data.errors.length) store.set('cleanupLastScan', data.checkedAt);
  return { ...data, lastSuccessfulScan: store.get('cleanupLastScan') };
}

async function scanCleanupInventory(c: Config, store: Store, runtime: Runtime, physical: Map<string, { registered: Awaited<ReturnType<typeof worktrees>>; space: Awaited<ReturnType<typeof filesystemSpace>>; error?: string }>, signal?: AbortSignal) {
  // Service discovery uses its operation lifetime; offline scans retain their bounded deadline.
  signal = AbortSignal.any([readContext()?.signal ?? AbortSignal.timeout(30_000), ...signal ? [signal] : []]);
  // Reuse path readings only within this inventory; destructive reviews still inspect fresh identity.
  const canonical = canonicalPaths();
  let work = 0;
  const checkpoint = async () => {
    signal!.throwIfAborted();
    if (++work % 64 === 0) { await yieldToEventLoop(undefined, { signal }); await backgroundCheckpoint(); }
  };
  const append = <T>(index: Map<string, T[]>, path: string, value: T) => {
    const values = index.get(path) ?? []; values.push(value); index.set(path, values);
  };
  const at = new Date().toISOString(), actions = store.cleanupActions(), errors: { repository: string; message: string }[] = [];
  let threads: readonly RuntimeRun[] = [], shellKnown = false;
  try { threads = (await backgroundRead(() => runtime.inventorySnapshot())).runs; shellKnown = true; } catch (e) { errors.push({ repository: 'T3', message: safeError(e) }); }
  const bindingsByPath = new Map<string, RuntimeRun[]>(), threadPaths = new Map<string, string>();
  for (const thread of threads) {
    if (thread.worktreePath) {
      const path = canonical(thread.worktreePath); threadPaths.set(thread.id, path); append(bindingsByPath, path, thread);
    }
    await checkpoint();
  }
  const jobs = store.jobsByIds([...store.workspaceJobIds(), ...store.jobIdsForThreads([...threadPaths.keys()])]);
  const items: CleanupInventoryItem[] = [], repositories: { path: string; freeBytes: number | null }[] = [];
  const filesystems: { id: string | null; freeBytes: number | null; repositories: string[] }[] = [];
  for (const project of c.projects) {
    signal?.throwIfAborted();
    if (!physical.has(project.repoPath)) {
      let registered: Awaited<ReturnType<typeof worktrees>> = [], error: string | undefined;
      try { registered = await backgroundRead(() => worktrees(project.repoPath, signal)); } catch (e) { error = safeError(e); }
      const space = await filesystemSpace(project.repoPath);
      physical.set(project.repoPath, { registered, space, error });
    }
    const { registered, space, error } = physical.get(project.repoPath)!;
    if (error) errors.push({ repository: project.repoPath, message: error });
    repositories.push({ path: project.repoPath, freeBytes: space.freeBytes });
    const filesystem = space.id ? filesystems.find(f => f.id === space.id) : undefined;
    if (filesystem) filesystem.repositories.push(project.repoPath);
    else filesystems.push({ ...space, repositories: [project.repoPath] });
    const localJobs = jobs.filter(j => j.projectId === project.trackerProjectId), localThreads = threads.filter(t => t.projectId === project.runtimeProjectId);
    const localActions = actions.filter(a => a.targets.some(t => t.projectId === project.trackerProjectId));
    const paths = new Set<string>(), treesByPath = new Map<string, typeof registered[number]>(), jobsByPath = new Map<string, Job[]>();
    const unresolved = new Set<string>(), confirmed = new Set<string>(), actionAttempt = new Map<string, string>(), lastOutcomes = new Map<string, NonNullable<CleanupInventoryItem['lastOutcome']>>();
    for (const tree of registered) {
      const path = canonical(tree.path); paths.add(path); if (!treesByPath.has(path)) treesByPath.set(path, tree); await checkpoint();
    }
    for (const job of localJobs) {
      const owned = new Set(jobPaths(job).map(canonical));
      for (const path of owned) paths.add(path);
      const bound = threadPaths.get(job.threadId); if (bound) owned.add(bound);
      for (const path of owned) append(jobsByPath, path, job);
      await checkpoint();
    }
    for (const thread of localThreads) {
      const path = threadPaths.get(thread.id); if (path) paths.add(path); await checkpoint();
    }
    for (const action of localActions) for (const target of action.targets.filter(t => t.projectId === project.trackerProjectId)) {
      const path = canonical(target.path); paths.add(path);
      if (cleanupActionPending(action, path, canonical)) unresolved.add(path);
      if (action.outcomes.some(o => canonical(o.path) === path && o.state === 'confirmed')) confirmed.add(path);
      if (action.updatedAt > (actionAttempt.get(path) ?? '')) actionAttempt.set(path, action.updatedAt);
      const outcome = action.outcomes.find(o => canonical(o.path) === path);
      if (outcome && action.updatedAt >= (lastOutcomes.get(path)?.updatedAt ?? '')) lastOutcomes.set(path, { ...outcome, actionId: action.id, updatedAt: action.updatedAt });
      await checkpoint();
    }
    const primaryPath = registered[0] && canonical(registered[0].path);
    for (const path of paths) {
      await checkpoint();
      const bindings = bindingsByPath.get(path) ?? [], owned = jobsByPath.get(path) ?? [], jobRows = owned.map(publicJob);
      const lastAttempt = [...jobRows.map(j => j.lastAttempt), actionAttempt.get(path)].filter((at): at is string => !!at).sort().at(-1) ?? null;
      const tree = treesByPath.get(path), present = existsSync(path), primary = primaryPath === path;
      const active = bindings.some(t => t.hasActiveRun || t.pendingInput || t.backgroundWork.length || t.hasQueuedWork) || owned.some(j => !['complete', 'dismissed'].includes(j.state));
      const state = primary ? 'primary' : active ? 'active' : !shellKnown ? 'unknown' : unresolved.has(path) ? 'blocked' : !present ? tree ? 'stale-registration' : confirmed.has(path) || owned.some(j => j.workspaceCleanedAt) ? 'complete' : 'missing' : owned.some(j => j.workspaceCleanupError) ? 'blocked' : owned.some(j => !j.workspaceCleanedAt) ? 'pending' : 'review';
      const cached = JSON.parse(store.get(`cleanupSize:${pathDigest(project.trackerProjectId, path)}`) ?? 'null');
      const size = cached ? { state: cached.state === 'error' ? 'error' : Date.now() - Date.parse(cached.checkedAt) < 300_000 && cached.head === tree?.head ? 'known' : 'stale', bytes: cached.bytes, checkedAt: cached.checkedAt } : { state: 'unknown', bytes: null };
      items.push({ projectId: project.trackerProjectId, repository: project.repoPath, path, branch: tree?.branch ?? bindings[0]?.branch ?? '', head: tree?.head ?? '', present, registered: !!tree,
        ownership: !shellKnown ? 'unknown' : owned.length > 1 || bindings.length > 1 ? 'shared' : owned.length ? 'factory' : bindings.length ? 't3-only' : 'orphan',
        state, lastAttempt, lastOutcome: lastOutcomes.get(path), jobs: jobRows, bindings: bindings.map(threadIdentity), size, checkedAt: at });
    }
  }
  const terminalAccess = shellKnown ? await backgroundRead(() => cleanupTerminalAccess(runtime, jobs.map(jobCleanupCode))) : null;
  for (const item of items) item.next = cleanupPresentation(item, terminalAccess ? terminalAccess.state === 'available' : undefined);
  signal.throwIfAborted();
  const maintenance = JSON.parse(store.get('cleanupMaintenance') ?? 'null');
  const stalled = !!maintenance && ['pending', 'inspecting'].includes(maintenance.state) && Date.now() - Date.parse(maintenance.lastAttempt) > Math.max(c.pollSeconds ?? 60, 900) * 2000;
  return { lastSuccessfulScan: store.get('cleanupLastScan'), stalled, items, checkedAt: at, errors, repositories, filesystems, terminalAccess, resultsCheckedAt: at, policy: { ignoredFiles: "disposable" }, automationEnabled: c.enabled, maintenance, actions: actions.slice(0, 50) };
}

type CleanupSnapshot = Awaited<ReturnType<typeof discoverCleanupInventory>>;
type InventoryFilters = { query?: string; repository?: string; ownership?: string; state?: string; view?: string; sort?: string };
const pathDigest = (projectId: string, path: string) => digest([projectId, path]);
const catalogIdentity = (c: Config) => digest([c.stateDir, c.projects.map(p => [p.trackerProjectId, p.runtimeProjectId, p.repoPath, p.baseBranch]), c.runtime]);
function savedCatalog(c: Config, store: Store): CleanupSnapshot | null {
  try {
    const saved = JSON.parse(store.get('cleanupCatalog') ?? 'null');
    return saved?.version === 1 && saved.identity === catalogIdentity(c) && Array.isArray(saved.data?.items) && typeof saved.data.checkedAt === 'string' ? saved.data : null;
  } catch { return null; }
}

function inventoryView(data: CleanupSnapshot, offset: number, limit: number, filters: InventoryFilters) {
  const groups = { ready: 0, attention: 0, retrying: 0, protected: 0, gone: 0 }, views = { retained: 0, protected: 0, missing: 0, removed: 0 };
  const filtered: CleanupInventoryItem[] = [];
  // The page views never list primary checkouts; the older views keep them for state filters and counts.
  const pageView = ['present', 'ready', 'blocked', 'inuse'].includes(filters.view ?? '');
  for (const item of data.items) if (cleanupMatches(item, filters) && !(pageView && item.state === 'primary')) {
    const group = item.next!.group, view = group === 'protected' ? 'protected' : item.present ? 'retained' : item.state === 'complete' ? 'removed' : 'missing';
    groups[group]++; views[view]++;
    if (!filters.view || filters.view === 'overview' && ['ready', 'attention'].includes(group) || filters.view === 'present' && item.present || filters.view === 'blocked' && item.present && ['attention', 'retrying'].includes(group) || filters.view === 'inuse' && group === 'protected' || filters.view === group || filters.view === view) filtered.push(item);
  }
  filtered.sort((a, b) => filters.sort === 'action' ? compareCleanupItems(a, b) : filters.sort === 'size' ? (b.size.bytes ?? -1) - (a.size.bytes ?? -1) : filters.sort === 'attempt' ? String(b.lastAttempt ?? '').localeCompare(a.lastAttempt ?? '') : String(filters.sort === 'branch' ? a.branch : filters.sort === 'repository' ? a.repository : a.path).localeCompare(String(filters.sort === 'branch' ? b.branch : filters.sort === 'repository' ? b.repository : b.path)));
  const items = filters.view === 'overview' ? ['ready', 'attention'].flatMap(group => filtered.filter(i => i.next!.group === group).slice(offset, offset + Math.max(1, Math.floor(limit / 2)))) : filtered.slice(offset, offset + limit);
  const nextRetry = data.items.flatMap(i => i.jobs.map(j => j.nextRetry)).filter((at): at is string => !!at && Date.parse(at) > Date.now()).sort()[0] ?? null;
  return { ...data, nextRetry, items, total: filtered.length, inventoryTotal: data.items.length, offset, limit, groups, views,
    counts: Object.fromEntries(['pending', 'blocked', 'active', 'missing', 'complete', 'stale-registration', 'review', 'unknown', 'primary'].map(state => [state, data.items.filter(i => i.state === state).length])), present: data.items.filter(i => i.present).length };
}

// Explicit/offline discovery retains its bounded, cancellable seam; browser reads use the maintained catalog below.
export async function cleanupInventory(c: Config, store: Store, runtime: Runtime, offset = 0, limit = 50, signal?: AbortSignal, filters: InventoryFilters = {}) {
  return inventoryView(await discoverCleanupInventory(c, store, runtime, signal), offset, limit, filters);
}

export async function refreshCleanupCatalog(c: Config, store: Store, runtime: Runtime, signal?: AbortSignal) {
  const data = await discoverCleanupInventory(c, store, runtime, signal), previous = savedCatalog(c, store);
  // An incomplete scan cannot tell us which worktrees have disappeared.
  store.pruneCleanup(new Date().toISOString(), data.errors.length ? undefined : data.items.filter(item => item.present).map(item => pathDigest(item.projectId, item.path)));
  store.setMany({
    ...data.errors.length && previous ? {} : { cleanupCatalog: JSON.stringify({ version: 1, identity: catalogIdentity(c), data }) },
    cleanupCatalogRefresh: JSON.stringify({ refreshing: false, errors: data.errors }),
  });
}

// Keep the expensive ownership overlay separate from filters, page bounds and the retry clock.
function catalogProjection(c: Config, store: Store) {
  const observedAt = new Date().toISOString(), saved = savedCatalog(c, store);
  const refresh = JSON.parse(store.get('cleanupCatalogRefresh') ?? '{}');
  const empty: CleanupSnapshot = { items: [], checkedAt: '', resultsCheckedAt: observedAt, errors: [], repositories: c.projects.map(p => ({ path: p.repoPath, freeBytes: null })), filesystems: [], terminalAccess: null, lastSuccessfulScan: null, stalled: false, policy: { ignoredFiles: 'disposable' }, automationEnabled: c.enabled, maintenance: null, actions: [] };
  const data = saved ?? empty;
  const ids = data.items.flatMap(item => item.jobs.map(job => job.id));
  const jobs = new Map(store.jobsByIds(ids).map(job => [job.id, job]));
  data.items = data.items.map(item => {
    const current = item.jobs.map(job => jobs.get(job.id)).filter(job => job !== undefined);
    const bindings = item.bindings.map(binding => {
      const job = current.find(job => job.threadId === binding.id), thread = job?.thread;
      if (!thread || thread.worktreePath !== item.path || thread.updatedAt < binding.updatedAt || !['completed', 'failed', 'interrupted', 'cancelled'].includes(thread.status) || thread.pending || thread.background.length) return binding;
      return { ...binding, status: thread.status, hasActiveRun: false, hasQueuedWork: false, pending: null, background: [], updatedAt: thread.updatedAt };
    });
    const active = current.some(job => !['complete', 'dismissed'].includes(job.state)) || bindings.some(binding => binding.hasActiveRun || binding.pending || binding.background.length || binding.hasQueuedWork);
    const state = item.state === 'primary' ? 'primary' : active ? 'active' : item.state === 'active' ? 'pending' : item.state;
    return { ...item, jobs: current.map(publicJob), bindings, state };
  });
  const actions = store.cleanupActions();
  const projected = projectCleanupResults(data, actions.toSorted((a, b) => a.updatedAt.localeCompare(b.updatedAt)).map(action => ({ id: action.id, input: { targets: action.targets }, result: { data: action } })));
  for (const item of projected.items) item.next = { ...cleanupPresentation(item, data.terminalAccess ? data.terminalAccess.state === 'available' : undefined) };
  return { data: { ...projected, actions: actions.slice(0, 50), errors: refresh.errors?.length ? refresh.errors : data.errors }, refreshing: !saved || !!refresh.refreshing };
}

const projections = new WeakMap<Store, { key: string; value: ReturnType<typeof catalogProjection> }>();
export function readCleanupCatalog(c: Config, store: Store, offset = 0, limit = 50, filters: InventoryFilters = {}) {
  const revisions = store.statusRevisions();
  const key = `${catalogIdentity(c)}:${revisions.cleanupRevision}:${revisions.jobs}`;
  let cached = projections.get(store);
  if (cached?.key !== key) {
    cached = { key, value: immutableProjection(catalogProjection(c, store)) };
    projections.set(store, cached);
  }
  const { data, refreshing } = cached.value;
  const result = inventoryView({ ...data, resultsCheckedAt: new Date().toISOString(), automationEnabled: c.enabled,
    maintenance: JSON.parse(store.get('cleanupMaintenance') ?? 'null') }, offset, limit, filters);
  return { ...result, refreshing, staleResults: false };
}

function confirmAbsentActions(store: Store, detail: Awaited<ReturnType<typeof inspectCleanup>>) {
  if (!detail.workspace || detail.workspace.present || detail.workspace.registered || detail.bindings.length || detail.checks.some(c => !c.override && c.state !== 'pass')) return;
  const canonical = canonicalPaths();
  for (const action of store.cleanupActions().filter(a => cleanupActionPending(a, detail.path, canonical) || a.state === 'pending' && a.targets.some(t => canonical(t.path) === detail.path))) {
    action.outcomes = action.outcomes.filter(o => canonical(o.path) !== detail.path);
    action.outcomes.push({ path: detail.path, state: 'confirmed', message: 'Already-absent finalization after pending or uncertain cleanup; removal attribution unknown', physicalRemoval: false, freeSpaceChange: null });
    action.updatedAt = new Date().toISOString();
    const resolved = action.targets.every(t => cleanupTargetResolved(action, canonical(t.path), canonical));
    action.state = !resolved ? 'uncertain' : action.outcomes.some(o => o.state === 'failed') ? 'failed' : 'confirmed';
    store.saveCleanupAction(action);
    store.record('cleanup.confirmed', 'Verified already-absent outcome after uncertain response', { actionId: action.id, path: detail.path, physicalRemoval: false, fingerprint: detail.fingerprint });
    for (const job of store.jobsByIds(detail.jobs.map(j => j.id))) { job.workspaceCleanedAt = action.updatedAt; job.workspaceCleanupError = job.workspaceCleanupBlockedAt = undefined; store.save(job); }
  }
  detail.actions = store.cleanupActions().filter(a => a.targets.some(t => t.projectId === detail.projectId && canonical(t.path) === detail.path));
}

export async function manageCleanup(c: Config, store: Store, runtime: Runtime, tracker: Tracker, raw: unknown, operator = 'authenticated operator', boundary: Boundary = {}): Promise<any> {
  boundary.signal?.throwIfAborted();
  const input = cleanupRequestSchema.parse(raw);
  const paths: string[] = 'path' in input ? [input.path] : 'targets' in input ? input.targets.map(target => target.path)
    : input.type === 'force' ? [JSON.parse(store.get(`cleanupReview:${input.reviewId}`) ?? 'null')?.input?.path].filter(Boolean) : [];
  const lockPath = canonicalPaths(), targetsToLock = paths.map(lockPath);
  const lockIds = store.workspaceJobIds(new Set(targetsToLock), lockPath);
  return store.exclusive([...targetsToLock.map(path => `path:${path}`), ...lockIds.map(id => `job:${id}`), ...'id' in input ? [`cleanup:${input.id}`] : []], async () => {
    boundary.signal?.throwIfAborted();
    if (input.type === 'inventory') {
      await refreshCleanupCatalog(c, store, runtime, boundary.signal);
      return readCleanupCatalog(c, store, input.offset, input.limit, input);
    }
    if (input.type === 'inspect') {
      const detail = await inspectCleanup(c, store, runtime, tracker, { ...input, policy: "unused" }, boundary);
      confirmAbsentActions(store, detail);
      if (input.size) store.set(`cleanupSize:${pathDigest(input.projectId, detail.path)}`, JSON.stringify({ ...detail.size, head: detail.workspace?.head }));
      return detail;
    }
    if (input.type === 'review') {
      const detail = await inspectCleanup(c, store, runtime, tracker, { ...input, size: true }, boundary);
      boundary.signal?.throwIfAborted();
      const id = randomUUID(), expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
      const review = { id, expiresAt, input: { projectId: input.projectId, path: detail.path }, fingerprint: detail.fingerprint, detail };
      store.set(`cleanupReview:${id}`, JSON.stringify(review));
      return { ...detail, reviewId: id, expiresAt };
    }
    const previous = store.cleanupAction(input.id);
    if (previous) {
      if (JSON.stringify(previous.input) !== JSON.stringify(input)) throw new Error('Request ID already belongs to another cleanup action');
      return { ...previous, state: previous.state === 'requested' ? 'uncertain' : previous.state };
    }
    let review: any;
    if (input.type === 'force') {
      review = JSON.parse(store.get(`cleanupReview:${input.reviewId}`) ?? 'null');
      if (!review || Date.parse(review.expiresAt) <= Date.now()) throw new Error('Review expired; inspect this worktree again');
      if (input.confirmation !== review.input.path && input.confirmation !== basename(review.input.path)) throw new Error('Confirmation must exactly match the reviewed folder name or path');
    }
    const targets = input.type === 'force' ? [review.input] : input.targets;
    const action: CleanupAction = { id: input.id, input, operator, reason: safeError(input.reason), requestedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), state: 'requested', targets, outcomes: [], ...(review ? { reviewId: review.id, overridden: review.detail.overridden, identity: review.fingerprint } : {}) };
    const save = (state: CleanupAction['state']) => { action.state = state; action.updatedAt = new Date().toISOString(); store.saveCleanupAction(action); store.record(`cleanup.${state}`, `Cleanup ${input.type}: ${state}`, { actionId: action.id, operator, reason: action.reason, targets, reviewId: action.reviewId, overridden: action.overridden, identity: action.identity, outcomes: action.outcomes }); };
    save('requested');
    for (const target of targets) {
      let mutated = false;
      try {
        const project = projectFor(c, target.projectId), beforeFree = await freeBytes(project.repoPath);
        const canonical = canonicalPaths();
        if (store.cleanupActions().some(a => a.id !== action.id && cleanupActionPending(a, target.path, canonical))) throw cleanupError('check-failed', 'An earlier cleanup response is uncertain. Inspect its result; destructive requests are never replayed');
        // A native review binds the directory and its owners, even for an
        // otherwise eligible replacement at the same path. Legacy requests
        // still run the normal live checks without a prior inspection.
        const verifyReview = (detail: Awaited<ReturnType<typeof inspectCleanup>>) => {
          if (target.fingerprint && detail.fingerprint !== target.fingerprint)
            throw cleanupError('check-failed', 'Reviewed identity, content or activity changed; review again');
        };
        if (input.type !== 'retry') {
          const forced = input.type === 'force';
          const inspection = { ...target, size: forced, ...!forced ? { policy: 'unused' as const } : {} };
          let fresh = await inspectCleanup(c, store, runtime, tracker, inspection, boundary);
          verifyReview(fresh);
          const blocked = (detail: typeof fresh) => detail.checks.some(check => check.state !== 'pass' && (!forced || !check.override));
          if (onlyLeftovers(fresh)) {
            for (const t of fresh.terminals) await runtime.closeTerminal(t.threadId, t.terminalId);
            if (fresh.processCount && !boundary.processes) await reapOrphans(fresh.path, boundary.signal);
            await new Promise(resolve => setTimeout(resolve, 1500));
            fresh = await inspectCleanup(c, store, runtime, tracker, inspection, boundary);
          }
          if (forced && (!fresh.forceAllowed || fresh.fingerprint !== review.fingerprint)) throw cleanupError('check-failed', 'Reviewed identity, content or activity changed; review again');
          // Detached owners are then pinned by verifyDetachedOwners, so later activity also refuses removal.
          const recent = async (bindings: typeof fresh.bindings) => { if (boundary.idleMs && await recentlyActive(fresh.path, bindings, boundary.idleMs)) throw cleanupError('check-failed', 'Worktree was used recently; automatic maintenance keeps it'); };
          await recent(fresh.bindings);
          if (!forced && blocked(fresh)) {
            const refusals = fresh.checks.filter(check => check.state !== 'pass');
            throw cleanupError(firstCleanupCode(refusals.map(check => check.code)), refusals.map(check => check.detail).join('; '));
          }
          for (const job of store.jobsByIds(fresh.jobs.map(j => j.id))) { job.workspaceCleanup = { path: fresh.path, branch: fresh.workspace!.branch, head: fresh.workspace!.head }; store.save(job); }
          const owned = () => digest(fresh.jobs.map(j => jobIdentity(store, j.id))), ownedIdentity = owned();
          // Detach only the reviewed idle bindings, using T3's expected-path contract. No Stop is authorized here.
          for (const binding of fresh.bindings.filter(t => t.worktreePath)) {
            mutated = true;
            await runtime.detachWorkspace(binding);
            mutated = false;
          }
          // Later readings compare Git identity and status, not another full content hash: any edit shows in status or inode.
          type Identity = { head: string; branch: string; inode: string; present: boolean; registered: boolean; common: string; tracked: number; untracked: number; ignored: number; changes: { kind: string; path: string }[] };
          const identityOf = (w: Identity | null | undefined) => w ? JSON.stringify([w.head, w.branch, w.inode, w.present, w.registered, w.common, w.tracked, w.untracked, w.ignored, w.changes]) : '';
          const recheck = { ...inspection, size: false };
          // Nothing was detached for an unbound worktree, so the fresh reading still stands.
          const afterDetach = fresh.bindings.length ? await inspectCleanup(c, store, runtime, tracker, recheck, boundary) : fresh;
          if (identityOf(afterDetach.workspace) !== identityOf(fresh.workspace) || afterDetach.bindings.length || blocked(afterDetach)) throw cleanupError('check-failed', 'Worktree or live state changed while detaching; removal refused');
          // Detached owners still need fresh bounded reads; their shell status alone cannot prove an empty queue.
          await verifyDetachedOwners(runtime, fresh.bindings);
          if (owned() !== ownedIdentity) throw cleanupError('check-failed', 'Forge ownership changed');
          const assigned = fresh.jobs.length > 0;
          const final = await inspectWorkspace(project.repoPath, target.path, false, boundary.signal, assigned);
          if (identityOf(final) !== identityOf(fresh.workspace)) throw cleanupError('check-failed', 'Worktree changed before removal');
          const result = await removeWorkspace(project.repoPath, target.path, forced, async () => {
            const evidence = await inspectCleanup(c, store, runtime, tracker, recheck, boundary);
            if (identityOf(evidence.workspace) !== identityOf(fresh.workspace) || evidence.bindings.length || blocked(evidence)) throw cleanupError('check-failed', 'Final live or filesystem evidence changed; removal refused');
            await verifyDetachedOwners(runtime, fresh.bindings);
            await recent([]);
            if (owned() !== ownedIdentity) throw cleanupError('check-failed', 'Forge ownership changed before removal');
          }, () => { mutated = true; }, assigned);
          action.outcomes.push({ path: target.path, state: 'confirmed', message: result.outcome, physicalRemoval: result.physicalRemoval,
            freeSpaceChange: beforeFree === null ? null : await freeBytes(project.repoPath).then(n => n === null ? null : n - beforeFree) });
          for (const job of store.jobsByIds(fresh.jobs.map(j => j.id))) { job.workspaceCleanedAt = new Date().toISOString(); job.workspaceCleanupError = job.workspaceCleanupBlockedAt = undefined; store.save(job); }
        } else {
          if (target.fingerprint) verifyReview(await inspectCleanup(c, store, runtime, tracker, { ...target, policy: 'unused' }, boundary));
          const path = canonical(target.path);
          if (path !== resolve(target.path)) throw cleanupError('check-failed', 'Worktree path contains a symlink or alias; inspect its canonical registered path');
          const shell = await runtime.snapshot(true);
          const threads = shell.runs.filter(t => t.worktreePath && canonical(t.worktreePath) === path);
          const ids = [...store.workspaceJobIds(new Set([path]), canonical), ...store.jobIdsForThreads(threads.map(t => t.id))];
          const jobs = store.jobsByIds(ids).filter(j => j.projectId === target.projectId);
          if (jobs.length !== 1) throw cleanupError('one-owner-required', 'Normal maintenance requires one Forge-owned job; use a force review for uncertain historical ownership');
          const job = jobs[0];
          if (!['complete', 'dismissed'].includes(job.state) && !job.workspaceCleanup) throw cleanupError('check-failed', 'Job is active; cleanup cannot dispatch or finish work');
          const wasPresent = existsSync(target.path);
          // Calling the normal verifier directly bypasses only its retry cooldown. Each step re-reads ownership.
          const result = await cleanupCompletedWorkspace(c, store, runtime, tracker, store.job(job.id)!, { ...boundary, actionId: action.id });
          mutated = !!result?.uncertain;
          const current = store.job(job.id)!, physical = await inspectWorkspace(project.repoPath, target.path);
          const code = jobCleanupCode(current);
          if (code) throw cleanupError(code, current.workspaceCleanupError!);
          const absent = !physical.present && !physical.registered;
          action.outcomes.push({ path: target.path, state: absent ? 'confirmed' : 'pending', message: absent ? 'Directory and Git registration absent' : 'Maintenance advanced; retry to continue', physicalRemoval: absent && wasPresent,
            freeSpaceChange: beforeFree === null ? null : await freeBytes(project.repoPath).then(n => n === null ? null : n - beforeFree) });
        }
      } catch (error) { const message = safeError(error); action.outcomes.push({ path: target.path, state: mutated ? 'uncertain' : 'failed', message, code: cleanupCodeOf(error, message) }); }
      save('requested');
    }
    save(action.outcomes.some(o => o.state === 'uncertain') ? 'uncertain' : action.outcomes.some(o => o.state === 'failed') ? 'failed' : action.outcomes.some(o => o.state === 'pending') ? 'pending' : 'confirmed');
    return action;
  });
}

// Recent activity keeps a just-created or just-used worktree out of automatic removal.
const RECLAIM_IDLE_MS = 24 * 3_600_000;
// Matches the Forge job retry cooldown: a refused candidate waits for something outside maintenance to change.
const RECLAIM_RETRY_MS = 15 * 60_000;
async function recentlyActive(path: string, bindings: { updatedAt: string; latestUserMessageAt?: string | null; latestRunCompletedAt?: string | null }[], idleMs = RECLAIM_IDLE_MS) {
  const directory = await lstat(path).catch(() => null);
  const last = Math.max(directory?.mtimeMs ?? Infinity, ...bindings.flatMap(b => [b.updatedAt, b.latestUserMessageAt, b.latestRunCompletedAt]).map(at => Date.parse(at ?? '')).filter(Number.isFinite));
  return Date.now() - last < idleMs;
}

// Blocked cleanups wait for something outside the scheduler to change, so retrying every cycle only repeats their cost.
const CLEANUP_RETRY_MINUTES = 15;
// An unrecorded or unreadable block time retries now.
const cleanupDue = (job: Job) => !(Date.now() - Date.parse(job.workspaceCleanupBlockedAt ?? '') < CLEANUP_RETRY_MINUTES * 60_000);
export const cleanupPending = (job: Job) => (job.state === 'complete' || job.state === 'dismissed' || !!job.workspaceCleanup) && !job.workspaceCleanedAt && cleanupDue(job);

// One existing cleanup step per job per sweep. Re-read durable state after every queued command;
// intermediate steps resume on the next pass, even after a service restart. Forge jobs go first;
// then the catalog's merged unused worktrees, one removal per step.
export async function cleanupNextWorkspace(c: Config, store: Store, runtime: Runtime, tracker: Tracker, visited: Set<string>, boundary: Boundary = {}): Promise<boolean> {
  const job = store.uncleanedJobs().find(job => !visited.has(job.id) && cleanupPending(job));
  if (!job) return reclaimUnusedWorkspace(c, store, runtime, tracker, visited, boundary);
  visited.add(job.id);
  const path = job.workspaceCleanup?.path ?? job.thread?.worktreePath ?? job.dismissedWorktreePath;
  await store.exclusive([`job:${job.id}`, ...path ? [`path:${canonicalPath(path)}`] : []], async () => {
    const current = store.job(job.id);
    if (current && cleanupPending(current)) await cleanupCompletedWorkspace(c, store, runtime, tracker, current);
  });
  return true;
}

// Background maintenance over the persisted catalog: worktrees with no unfinished Forge cleanup, removed by the
// same serialized unused-removal executor as Delete unused. Returns true while a step ran, false when the sweep is done.
export async function reclaimUnusedWorkspace(c: Config, store: Store, runtime: Runtime, tracker: Tracker, visited: Set<string>, boundary: Boundary = {}): Promise<boolean> {
  // manageCleanup rechecks pending outcomes under the path lock; this read only skips known holds cheaply.
  const catalog = savedCatalog(c, store), actions = store.cleanupActions();
  for (const item of catalog?.items ?? []) {
    const key = `path:${item.path}`, checked = `cleanupReclaimChecked:${pathDigest(item.projectId, item.path)}`;
    if (visited.has(key)) continue;
    visited.add(key);
    // Finished jobs whose own verification can no longer complete (missing report or ticket, interrupted removal) fall back to the
    // unused policy; a job that has not failed yet keeps its workspace until its own cleanup records a result.
    if (!item.present || (!item.registered && !item.jobs.length) || ['primary', 'active', 'unknown'].includes(item.state) || ['shared', 'unknown'].includes(item.ownership) || item.next?.action !== 'remove' || item.jobs.some(job => !['complete', 'dismissed'].includes(job.state) || (!job.workspaceCleanedAt && !job.error))) continue;
    // A foreground command owns this path; it goes first and the next sweep reads its outcome.
    if (store.isLocked(key) || actions.some(a => cleanupActionPending(a, item.path))) continue;
    if (Date.now() - (Date.parse(store.get(checked) ?? '') || 0) < RECLAIM_RETRY_MS || await recentlyActive(item.path, item.bindings)) continue;
    const target = { projectId: item.projectId, path: item.path };
    const eligible = await store.exclusive([key], async () => {
      // A foreground command may have finished while we waited. Check its outcome before touching processes.
      if (store.cleanupActions().some(a => cleanupActionPending(a, item.path))) return false;
      const detail = await inspectCleanup(c, store, runtime, tracker, { ...target, policy: 'unused' }, boundary);
      store.set(checked, new Date().toISOString());
      if (detail.ownership === 'shared' || await recentlyActive(detail.path, detail.bindings)) return false;
      if (detail.state !== 'eligible' && !(detail.workspace?.present && onlyLeftovers(detail))) return false;
      // A non-orphan process keeps the worktree without recording a refusal every sweep.
      return !detail.processCount || (!boundary.processes && (await reapOrphans(detail.path, boundary.signal)).length > 0);
    });
    // The executor takes the path and job locks together and rechecks live evidence before removal.
    if (eligible) await manageCleanup(c, store, runtime, tracker, { type: 'remove', id: randomUUID(), targets: [target], reason: 'Automatic maintenance: merged, clean, unused worktree' }, 'automatic maintenance', { ...boundary, idleMs: RECLAIM_IDLE_MS });
    return true;
  }
  return false;
}

export async function cleanupCompletedWorkspace(c: Config, store: Store, runtime: Runtime, tracker: Tracker, job: Job, boundary: { processes?: typeof processWorkspaces; actionId?: string } = {}) {
  let mutationUncertain = false;
  const mutate = async (work: () => Promise<unknown>) => { mutationUncertain = true; await work(); mutationUncertain = false; };
  const identity = (j: Job) => JSON.stringify([j.threadId, j.projectId, j.taskId, j.messageId, j.command, j.reportPath, j.state, j.createdAt]);
  job.workspaceCleanupAttemptedAt = new Date().toISOString(); store.save(job);
  // Ownership compares the launch command, which only a read by ID returns.
  const ownership = identity(store.job(job.id) ?? job);
  const maintenance = (patch: Record<string, unknown>) => store.set('cleanupMaintenance', JSON.stringify({ ...JSON.parse(store.get('cleanupMaintenance') ?? '{}'), lastAttempt: job.workspaceCleanupAttemptedAt, jobId: job.id, error: undefined, ...patch }));
  maintenance({ state: 'inspecting' });
  const checkOwner = () => {
    const current = store.job(job.id);
    if (!current || identity(current) !== ownership) throw cleanupError('check-failed', 'Forge ownership changed before command stop');
  };
  try {
    const recorded = [...new Set(jobPaths(job).map(canonicalPath))];
    if (store.cleanupActions().some(a => a.id !== boundary.actionId && recorded.some(p => cleanupActionPending(a, p)))) throw cleanupError('check-failed', 'Operator cleanup outcome is uncertain; preserve workspace pending inspection');
    // A recorded workspace that is neither on disk nor registered leaves nothing to clean; verifying it every retry only churns.
    const configured = c.projects.find(p => p.trackerProjectId === job.projectId);
    const registered = recorded.length && configured ? (await worktrees(configured.repoPath)).map(t => canonicalPath(t.path)) : [];
    // A dismissed launch may never have acquired a workspace. Check even archived runs before finalizing it.
    const dismissedSnapshot = !recorded.length && job.state === 'dismissed' ? await runtime.snapshot(true) : undefined;
    const threadAbsent = dismissedSnapshot && !dismissedSnapshot.runs.some(t => t.id === job.threadId);
    if (threadAbsent || (recorded.length && recorded.every(p => !existsSync(p) && !registered.includes(p)))) {
      store.record('cleanup.confirmed', 'Already-absent workspace finalized', { path: recorded[0], outcome: 'already-absent', physicalRemoval: false }, job.id);
      job.workspaceCleanedAt = new Date().toISOString(); job.workspaceCleanupError = job.workspaceCleanupBlockedAt = job.workspaceCleanupCode = undefined; store.save(job);
      maintenance({ state: 'complete', lastSuccess: job.workspaceCleanedAt });
      return;
    }
    // A worktree of a project that is no longer configured cannot be verified; keep it quietly instead of alarming every retry.
    if (!configured) { job.workspaceCleanupError = 'Project is no longer configured; worktree kept'; job.workspaceCleanupCode = 'check-failed'; job.workspaceCleanupBlockedAt = new Date().toISOString(); store.save(job); return; }
    const project = jobProject(c, job), fresh = dismissedSnapshot ?? await runtime.snapshot(true), thread = fresh.runs.find(t => t.id === job.threadId);
    if (!thread) throw cleanupError('check-incomplete', 'Completion thread is unavailable; use explicit deletion review');
    if (thread.projectId !== project.runtimeProjectId) throw cleanupError('check-failed', 'Thread no longer belongs to its Forge project');
    const commands = thread.backgroundWork.some(t => t.kind === 'command');
    let reportText: string | undefined, reportWrittenAt = Infinity;
    if (commands || job.commandStop || !job.completedAt) {
      reportText = readFileSync(job.reportPath, 'utf8');
      reportWrittenAt = statSync(job.reportPath).mtimeMs;
      const report = readCompletionReport(job);
      if (report.status === 'awaiting-human') throw cleanupError('check-failed', 'Completion is awaiting human input');
      await verifyCompletionReport(c, tracker, job, thread, report);
      if (job.kind === 'ticket') {
        const task = await tracker.task(job.taskId!, project.trackerProjectId);
        if (!ticketClosed(project, task, report.prUrls.length > 0)) throw cleanupError('check-incomplete', 'Ticket is no longer Done');
      }
      checkOwner();
      job.prUrls = report.prUrls;
      job.completedAt ??= job.dismissedAt ?? new Date().toISOString();
      store.save(job);
    }
    const snapshotAt = thread.updatedAt;
    const completedAt = Date.parse(job.completedAt!);
    const userCompletedAt = Math.min(completedAt, reportWrittenAt);
    const busy = (t: RuntimeRun) => t.phase(c.monitoringTimeoutMinutes, false) === 'executing' || t.phase() === 'waiting-on-human' || !!t.orphaned || t.backgroundWork.some(task => task.kind !== 'monitor' && !(t.id === job.threadId && task.kind === 'command'));
    const resumed = (t: RuntimeRun) => Date.parse(t.latestUserMessageAt ?? job.createdAt) > userCompletedAt || Date.parse(t.latestRunCompletedAt ?? job.createdAt) > completedAt;
    // T3 could still recover an orphaned run, so its workspace stays until T3 ends the run.
    if (thread.orphaned) throw cleanupError('in-use', 'Thread has an orphaned T3 run; settle it in T3 before workspace cleanup');
    if (busy(thread)) throw cleanupError('in-use', 'Workspace still has active or pending work');
    if (resumed(thread)) throw cleanupError('resumed', 'Completed thread has resumed since completion');
    const pending = job.workspaceCleanup, workspace = pending?.path ?? thread.worktreePath;
    if (!workspace && commands) throw cleanupError('check-failed', 'Command workspace ownership cannot be verified');
    if (!workspace) { job.workspaceCleanedAt = new Date().toISOString(); store.save(job); return; }
    const path = canonicalPath(workspace);
    // The job's own record of this path is the evidence that lets a leftover directory count as removable.
    const physical = await inspectWorkspace(project.repoPath, path, false, undefined, true);
    if ((physical.present || physical.registered) && !physical.removable) throw cleanupError('check-failed', 'Preserve unregistered, locked or primary workspace');
    if (physical.tracked || physical.untracked) throw cleanupError('local-changes', `Preserve workspace changes: ${physical.tracked} tracked, ${physical.untracked} untracked`);
    const assigned = assignedBranch(job);
    if (!assigned) throw cleanupError('check-incomplete', 'Workspace was not assigned by a Forge launch');
    const checkout = physical.present && !physical.leftover;
    const checkoutBranch = checkout ? await git(path, ['rev-parse', '--abbrev-ref', 'HEAD']) : null;
    const branch = pending?.branch ?? (checkoutBranch && checkoutBranch !== 'HEAD' ? checkoutBranch : thread.branch ?? assigned);
    if (thread.worktreePath && canonicalPath(thread.worktreePath) !== path) throw cleanupError('check-failed', 'Thread workspace changed during cleanup');
    if (path === canonicalPath(project.repoPath)) throw cleanupError('check-failed', 'Preserve the primary checkout');
    const bound = (t: RuntimeRun) => t.worktreePath != null && (canonicalPath(t.worktreePath) === path || canonicalPath(t.worktreePath).startsWith(path + sep));
    // T3 binds subagents to their parent's worktree. They belong to the job, but only once idle.
    const shared = (threads: readonly RuntimeRun[], subagents: RuntimeRun[]) => threads.some(t => t.id !== thread.id && !subagents.some(s => s.id === t.id) && bound(t));
    const subagents = subagentDescendants(fresh.runs, thread.id);
    if (shared(fresh.runs, subagents)) throw cleanupError('check-failed', 'Workspace is shared with another thread');
    if (subagents.some(t => busy(t) || resumed(t))) throw cleanupError('in-use', 'Workspace is shared with an active subagent');
    const head = await verifyCleanupHead(c, store, tracker, job, fresh.runs, branch, path);
    if (pending && pending.head !== head) throw cleanupError('check-failed', 'Verified workspace head changed');
    if (checkout) {
      if ((await dirtyEntries(path)).length || await git(path, ['rev-parse', 'HEAD']) !== head || (checkoutBranch !== branch && checkoutBranch !== 'HEAD')) throw cleanupError('local-changes', 'Preserve dirty or changed workspace');
    }
    if (commands) {
      if (job.commandStop && job.commandStop.status !== 'confirmed') throw cleanupError('command-stopping', `Command stop ${job.commandStop.status}; awaiting T3 confirmation`);
      await runtime.stopCommands(thread, completedAt, userCompletedAt, async () => {
        await verifyCompletionReport(c, tracker, job, thread, readCompletionReport(job));
        if (readFileSync(job.reportPath, 'utf8') !== reportText || (await dirtyEntries(path)).length || await git(path, ['rev-parse', 'HEAD']) !== head || await git(path, ['rev-parse', '--abbrev-ref', 'HEAD']) !== checkoutBranch) throw cleanupError('check-failed', 'Completion report or workspace changed before command stop');
        const latest = await runtime.snapshot(true), confirmed = latest.runs.find(t => t.id === thread.id), children = subagentDescendants(latest.runs, thread.id);
        checkOwner();
        if (!confirmed || confirmed.updatedAt !== snapshotAt || confirmed.projectId !== thread.projectId || confirmed.worktreePath !== thread.worktreePath || confirmed.branch !== thread.branch || busy(confirmed) || resumed(confirmed) || confirmed.hasActiveRun || confirmed.pendingInput || confirmed.backgroundWork.some(t => t.kind !== 'command') || shared(latest.runs, children) || children.some(t => busy(t) || resumed(t) || t.backgroundWork.length)) throw cleanupError('check-failed', 'Thread or workspace changed before command stop');
        job.commandStop = { status: 'requested', requestedAt: new Date().toISOString() };
        job.workspaceCleanupError = job.workspaceCleanupBlockedAt = undefined; store.save(job);
        log('job-command-stop-requested', { jobId: job.id, threadId: thread.id });
      });
      const confirmation = (await runtime.snapshot(true)).runs.find(t => t.id === thread.id);
      checkOwner();
      if (!confirmation || confirmation.backgroundWork.length || busy(confirmation) || resumed(confirmation)) throw cleanupError('command-stopping', 'Command stop requested; awaiting T3 confirmation');
      // Even immediate confirmation advances removal only on a subsequent maintenance pass.
      job.commandStop!.status = 'confirmed'; job.commandStop!.confirmedAt = new Date().toISOString(); store.save(job);
      return;
    }
    if (job.commandStop && job.commandStop.status !== 'confirmed') {
      job.commandStop.status = 'confirmed'; job.commandStop.confirmedAt = new Date().toISOString();
      job.workspaceCleanupError = job.workspaceCleanupBlockedAt = undefined; store.save(job);
      log('job-command-stop-confirmed', { jobId: job.id, threadId: thread.id });
    }
    const monitored = [thread, ...subagents].filter(t => t.backgroundWork.length);
    if (monitored.length) {
      for (const t of monitored) await mutate(() => runtime.stop(t.id));
      return;
    }
    const boundSubagents = subagents.filter(bound);
    if (boundSubagents.length) {
      for (const t of boundSubagents) await mutate(() => runtime.detachWorkspace(t));
      return; // Detach owned subagents before the job thread, one step per cycle.
    }
    if (thread.worktreePath) {
      job.workspaceCleanup = { path, branch, head }; job.workspaceCleanupError = job.workspaceCleanupBlockedAt = undefined; store.save(job);
      await mutate(() => runtime.detachWorkspace(thread));
      return; // Let T3 detach the idle provider session before removing its directory.
    }
    // T3 can leave this thread's idle setup shell open in the workspace. Close only its idle terminals; the process check stays authoritative.
    const terminals = (await runtime.terminals()).filter(t => t.threadId === thread.id && (t.status === 'starting' || t.status === 'running'));
    if (terminals.some(t => t.status === 'starting' || t.hasRunningSubprocess)) throw cleanupError('in-use', 'A T3 terminal for this thread is still running a command');
    if (terminals.length) {
      for (const t of terminals) await mutate(() => runtime.closeTerminal(thread.id, t.terminalId));
      return; // Let the shells exit before checking running processes.
    }
    const removal = await removeWorkspace(project.repoPath, path, false, async () => {
      if (!boundary.processes) await reapOrphans(path);
      const cwds = await (boundary.processes ?? processWorkspaces)();
      if (cwds.some(processInWorkspace(path))) throw cleanupError('in-use', 'A running process is still using the workspace');
      const latest = await runtime.snapshot(true), confirmed = latest.runs.find(t => t.id === thread.id), latestSubagents = subagentDescendants(latest.runs, thread.id);
      if (!confirmed || confirmed.updatedAt !== snapshotAt || confirmed.worktreePath !== null || confirmed.phase(c.monitoringTimeoutMinutes) === 'executing' || confirmed.phase() === 'waiting-on-human' || confirmed.backgroundWork.length || shared(latest.runs, latestSubagents) || latestSubagents.some(t => bound(t) || busy(t) || resumed(t) || t.backgroundWork.length)) throw cleanupError('check-failed', 'Thread or workspace changed before removal');
      await runtime.verifyIdle(confirmed, job.commandStop?.status === 'confirmed');
      for (const child of latestSubagents) await runtime.verifyIdle(child);
      if (checkout && (await git(path, ['rev-parse', 'HEAD']) !== head || (await dirtyEntries(path)).length || await git(path, ['rev-parse', '--abbrev-ref', 'HEAD']) !== checkoutBranch)) throw cleanupError('check-failed', 'Workspace changed before removal');
      checkOwner();
    }, () => { mutationUncertain = true; }, true);
    mutationUncertain = false;
    store.record('cleanup.confirmed', removal.outcome === 'removed' ? 'Worktree physically removed' : 'Already-absent workspace finalized', { path, ...removal }, job.id);
    job.workspaceCleanedAt = new Date().toISOString(); job.workspaceCleanupError = job.workspaceCleanupBlockedAt = undefined; store.save(job);
    maintenance({ state: 'complete', lastSuccess: job.workspaceCleanedAt });
    log('job-workspace-cleaned', { jobId: job.id, threadId: job.threadId, path });
  } catch (error) {
    const reason = safeError(error), code = cleanupCodeOf(error, reason);
    maintenance({ state: 'blocked', error: reason });
    const current = store.job(job.id);
    if (!current) { log('job-workspace-cleanup-blocked', { jobId: job.id, reason }); return; }
    if (identity(current) !== ownership) {
      current.workspaceCleanupError = reason; current.workspaceCleanupCode = code; current.workspaceCleanupBlockedAt = new Date().toISOString(); store.save(current); return;
    }
    if (job.commandStop?.status === 'requested' && code !== 'command-stopping') {
      job.commandStop.status = 'uncertain'; job.commandStop.error = reason;
    }
    if (job.workspaceCleanupError !== reason) log('job-workspace-cleanup-blocked', { jobId: job.id, reason });
    job.workspaceCleanupError = reason; job.workspaceCleanupCode = code; job.workspaceCleanupBlockedAt = new Date().toISOString(); store.save(job);
    return { uncertain: mutationUncertain };
  } finally {
    if (JSON.parse(store.get('cleanupMaintenance') ?? '{}').state === 'inspecting') maintenance({ state: 'pending' });
  }
}
