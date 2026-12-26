// Evidence shared by reconciliation, duplicate detection and workspace cleanup.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Config, Project } from './config.ts';
import { gh, pullRequestRef } from './github-client.ts';
import { safeError } from './log.ts';
import { readAll } from './read-context.ts';
import type { RuntimeRun } from './runtime.ts';
import { assignedBranch, type Job, type Store } from './store.ts';
import type { Ticket, Tracker } from './tracker.ts';
import { cleanupError, dirtyEntries, git } from './workspace.ts';

const reportSchema = z.object({
  jobId: z.string(), status: z.enum(['complete', 'awaiting-human', 'no-work']), reason: z.string(),
  prUrls: z.array(z.url()).default([]), createdTaskIds: z.array(z.string()).default([]),
  supersededBy: z.url().optional(),
  // Repair runs name the failed jobs of their run they repaired and those they left for a person.
  repairedJobs: z.array(z.string()).default([]), unrepairedJobs: z.array(z.string()).default([]),
  // An upstream review that covered a different range than it was given names it.
  range: z.object({ base: z.string().min(1), candidate: z.string().min(1) }).strict().optional(),
}).strict();
export type CompletionReport = z.infer<typeof reportSchema>;

export function jobProject(c: Config, job: Job): Project {
  const p = c.projects.find(p => p.trackerProjectId === job.projectId);
  if (!p) throw new Error(`Keep project ${job.projectId} configured while its jobs are unfinished; disable it instead of removing it`);
  return p;
}

async function readMergedPullRequest(project: Project, ref: ReturnType<typeof pullRequestRef>, allowSupporting = false) {
  const primary = ref?.repo === project.githubRepo.toLowerCase();
  if (!ref) throw new Error('Completion report PR is not a GitHub pull request URL');
  if (!primary && !allowSupporting) throw new Error('Completion report PR belongs to the wrong repository');
  const pr = z.object({
    state: z.enum(['OPEN', 'CLOSED', 'MERGED']), baseRefName: z.string(), headRefName: z.string().min(1).optional(),
    mergeCommit: z.object({ oid: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/) }).nullable(),
  }).parse(await gh(['pr', 'view', ref.number, '--repo', primary ? project.githubRepo : ref.repo, '--json', 'state,baseRefName,headRefName,mergeCommit']));
  if (pr.state !== 'MERGED' || !pr.mergeCommit) {
    throw new Error(`Completion report PR is not merged${primary ? '' : `: ${ref.repo}#${ref.number}`}`);
  }
  if (primary && pr.baseRefName !== project.baseBranch) throw new Error('Completed PR targets the wrong release branch');
  return { headBranch: pr.headRefName, mergeCommit: pr.mergeCommit.oid };
}
async function verifyMerged(project: Project, urls: string[], allowSupporting = false) {
  const refs = urls.map(pullRequestRef);
  if (allowSupporting && !refs.some(ref => ref?.repo === project.githubRepo.toLowerCase())) {
    throw new Error(`Completion report must include a PR in ${project.githubRepo}`);
  }
  for (const ref of refs) await readMergedPullRequest(project, ref, allowSupporting);
}
async function released(project: Project, head: string, release = `refs/remotes/origin/${project.baseBranch}`, signal?: AbortSignal): Promise<boolean> {
  const repo = project.repoPath;
  if (await git(repo, ['merge-base', '--is-ancestor', head, release], signal).then(() => true, () => false)) return true;
  // A squash merge leaves no ancestry. The branch's whole tree committed once onto its merge base has the same
  // patch-id as the squash commit, so `git cherry` can find it in the release branch.
  try {
    const base = await git(repo, ['merge-base', head, release], signal);
    const tree = await git(repo, ['rev-parse', `${head}^{tree}`], signal);
    if (tree === await git(repo, ['rev-parse', `${base}^{tree}`], signal)) return true;
    const squashed = await git(repo, ['-c', 'user.name=forge', '-c', 'user.email=cleanup@forge.invalid', 'commit-tree', tree, '-p', base, '-m', 'squash-merge check'], signal);
    const cherry = await git(repo, ['cherry', release, squashed, base], signal);
    return cherry.split('\n').filter(Boolean).every(line => line.startsWith('-'));
  } catch { return false; }
}
// Verify against the remote release tip without mutating branch refs or trusting an old tracking ref.
async function remoteReleaseTip(project: Project, signal?: AbortSignal): Promise<string> {
  const ref = `refs/heads/${project.baseBranch}`;
  const remote = await git(project.repoPath, ['ls-remote', '--exit-code', 'origin', ref], signal);
  const fields = remote.split(/\s+/);
  if (fields.length !== 2 || fields[1] !== ref || !/^[a-f0-9]{40,64}$/.test(fields[0])) throw new Error('Remote release branch could not be verified');
  // The tip is only comparable once its commit is local.
  if (!await git(project.repoPath, ['cat-file', '-e', `${fields[0]}^{commit}`], signal).then(() => true, () => false)) await git(project.repoPath, ['fetch', '--quiet', 'origin', ref], signal);
  return fields[0];
}
export async function verifyReleasedWorkspaceHead(project: Project, head: string, signal?: AbortSignal): Promise<string> {
  const tip = await remoteReleaseTip(project, signal);
  if (!await released(project, head, tip, signal)) throw cleanupError('unmerged', 'Workspace HEAD is not verified merged into the remote release branch');
  return tip;
}
async function branchTip(project: Project, branch: string): Promise<string> {
  return git(project.repoPath, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]).catch(() => '');
}
// Every commit a ref has pointed at, newest first, with how it got there; empty when Git keeps no reflog for it.
async function refHistory(path: string, ref: string): Promise<{ head: string; action: string }[]> {
  return (await git(path, ['reflog', 'show', '--format=%H %gs', ref]).catch(() => '')).split('\n').filter(Boolean)
    .map(line => { const [head, ...action] = line.split(' '); return { head, action: action.join(' ') }; });
}
// Entries that only moved a ref to a commit that already existed. Any other entry may have made the commit here.
const checkout = /^(?:reset: moving to |checkout: moving from |branch: (?:Created from|Reset to) |(?:merge|pull)\b[^:]*: Fast-forward$)/;
// Only the creation commit or a verified independent merge can be the final head. A released reflog entry is
// work published straight to the release branch, unless the checkout only visited it: a commit made here never is.
export async function untouchedHead(project: Project, branch: string, worktreePath?: string | null, supersession?: { head: string; tip: string }): Promise<string> {
  const history = await refHistory(project.repoPath, `refs/heads/${branch}`), created = history.at(-1)?.head;
  if (!created) return '';
  const tips = [await branchTip(project, branch)];
  // A leftover directory without its .git link is no checkout; only the branch refs can speak for it.
  if (worktreePath && existsSync(join(worktreePath, '.git'))) { tips.push(await git(worktreePath, ['rev-parse', 'HEAD'])); history.push(...await refHistory(worktreePath, 'HEAD')); }
  const expected = supersession?.head ?? created;
  if (!tips.every(head => head === expected) || !await released(project, created, supersession?.tip)) return '';
  const made = new Set(history.filter(entry => !checkout.test(entry.action)).map(entry => entry.head));
  for (const head of made) {
    if (head !== created && head !== supersession?.head && await released(project, head, supersession?.tip)) return '';
  }
  return expected;
}
// A delivered ticket is closed in a done status. One closed without delivery may also be cancelled (a duplicate,
// superseded, or cancelled by the owner) whatever the project's done statuses say.
export const ticketClosed = (project: Project, task: Ticket, delivered: boolean) => project.doneStatuses.includes(task.status) || !delivered && task.status === 'cancelled';
// A hold is unfinished work, even when the agent removed the ticket from the ready queue.
// A reconcile that cleared abandoned leftovers leaves its ticket open so it can start again.
async function verifyClosedWithoutDelivery(project: Project, task: Ticket, job: Job, thread: RuntimeRun, mayStayOpen: boolean, supersededBy?: string) {
  if ((!mayStayOpen || supersededBy) && !ticketClosed(project, task, false)) {
    throw new Error('Ticket remains unfinished; keep this job awaiting-human until the blocker is resolved');
  }
  const unmerged = cleanupError('unmerged', 'Unmerged work remains; deliver it through a PR or report awaiting-human');
  const branch = assignedBranch(job), worktree = thread.worktreePath && existsSync(thread.worktreePath) ? thread.worktreePath : null;
  if (worktree && (await git(worktree, ['status', '--porcelain']) || await git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']) !== branch)) throw unmerged;
  if (!branch || !await branchTip(project, branch)) throw new Error('Workspace head cannot be verified; inspect the work in T3 or report awaiting-human');
  let supersession: { head: string; tip: string } | undefined;
  if (supersededBy) {
    const pr = await readMergedPullRequest(project, pullRequestRef(supersededBy));
    if (!pr.headBranch || pr.headBranch === branch) throw new Error('Superseding PR must come from a different branch');
    const head = pr.mergeCommit, tip = await remoteReleaseTip(project);
    if (!await git(project.repoPath, ['merge-base', '--is-ancestor', head, tip]).then(() => true, () => false)) {
      throw cleanupError('unmerged', 'Superseding PR merge commit is not on the release branch');
    }
    supersession = { head, tip };
  }
  if (!await untouchedHead(project, branch, worktree, supersession)) throw unmerged;
}

// A report describes the current wait unless it is an awaiting-human report answered since it was written.
export function currentReport(job: Job, t: RuntimeRun): boolean {
  if (!existsSync(job.reportPath)) return false;
  const answeredAt = Math.max(0, ...[job.resumedAt, t.latestUserMessageAt].map(at => Date.parse(at ?? '') || 0));
  if (statSync(job.reportPath).mtimeMs > answeredAt) return true;
  try { return JSON.parse(readFileSync(job.reportPath, 'utf8')).status !== 'awaiting-human'; } catch { return true; }
}
class MissingCompletionReport extends Error {}
export function waitForReport(job: Job, thread: RuntimeRun, store: Store, error: unknown) {
  job.state = 'waiting';
  job.reason = safeError(error);
  if (error instanceof MissingCompletionReport) {
    job.reportMissing = true;
    const outcome = thread.latestTurnId && store.turnOutcome(job.id, thread.latestTurnId);
    if (outcome) job.reason = `T3 turn ${outcome} without a completion report; inspect in T3`;
  }
}
export function readCompletionReport(job: Job) {
  if (!existsSync(job.reportPath)) throw new MissingCompletionReport('Turn ended without a completion report; inspect in T3');
  const report = reportSchema.parse(JSON.parse(readFileSync(job.reportPath, 'utf8')));
  if (report.jobId !== job.id) throw new Error('Completion report job ID mismatch');
  return report;
}
export async function verifyCompletionReport(c: Config, tracker: Tracker, job: Job, t: RuntimeRun, report: CompletionReport) {
  const project = jobProject(c, job);
  const ticketJob = job.kind === 'ticket' || job.kind === 'reconcile';
  if (report.supersededBy && (!ticketJob || report.status !== 'no-work' || report.prUrls.length)) {
    throw new Error('Superseding PR evidence requires a ticket no-work report with empty prUrls');
  }
  if (ticketJob) {
    if (report.status !== 'complete' && report.prUrls.length) throw new Error('Ticket cannot finish as no-work');
    const task = await tracker.task(job.taskId!, project.trackerProjectId);
    if (!report.prUrls.length) await verifyClosedWithoutDelivery(project, task, job, t, job.kind === 'reconcile', report.supersededBy);
    else {
      if (!ticketClosed(project, task, true)) throw new Error('Ticket not yet verified Done in Kanvil');
      await verifyMerged(project, report.prUrls, true);
    }
  } else {
    // A repair's pull requests are verified merged like a ticket's; it may also end without one.
    if (job.kind === 'repair') await verifyMerged(project, report.prUrls);
    // A failure a repair leaves is recorded in the tracker, so a run that gave up never ends without a trace.
    if (job.kind === 'repair' && report.status === 'complete' && report.unrepairedJobs.length && !report.createdTaskIds.length) throw new Error('Repair left failed jobs unrepaired without a ticket; file one and list it in createdTaskIds');
    // An upstream review that created nothing reports no-work, so a truncated report cannot mark a release reviewed.
    if (job.kind === 'upstream' && report.status === 'complete' && !report.createdTaskIds.length) throw new Error('Upstream review reported complete without created tickets; report no-work if none were needed');
    for (const id of report.createdTaskIds) {
      const task = await tracker.task(id, project.trackerProjectId);
      if (task.projectId !== project.trackerProjectId) throw new Error(`${job.kind === 'upstream' ? 'Upstream review' : job.kind === 'repair' ? 'Repair' : 'Discovery'} report includes another project`);
      if (job.kind === 'upstream' && Date.parse(task.createdAt) < Date.parse(job.createdAt)) throw new Error('Upstream review report lists a ticket created before the review started');
    }
  }
}

const mergedSchema = z.object({ state: z.string(), headRefName: z.string(), headRefOid: z.string().regex(/^[0-9a-f]{40,64}$/) });
// A merged pull request is immutable, so its head is remembered and never read from GitHub twice.
async function mergedPullRequest(project: Project, url: string, store?: Store, persist = true) {
  const key = `prMerged:${url}`, known = store?.get(key);
  if (known) return mergedSchema.parse(JSON.parse(known));
  const pr = mergedSchema.parse(await gh(['pr', 'view', url, '--repo', project.githubRepo, '--json', 'state,headRefName,headRefOid']));
  if (persist && pr.state === 'MERGED') store?.set(key, JSON.stringify(pr));
  return pr;
}
export async function historicalArtifacts(project: Project, history: Job[], threads: readonly RuntimeRun[], expectedBranch?: string, store?: Store, persist = true) {
  const branches = new Map<string, string>(), inactiveThreads = new Set<string>();
  for (const job of history) {
    const thread = threads.find(t => t.id === job.threadId);
    const branch = expectedBranch ?? job.workspaceCleanup?.branch ?? job.dismissedBranch ?? assignedBranch(job) ?? thread?.branch;
    if (!branch) continue;
    if (job.state === 'dismissed') {
      if (!job.dismissedAt) continue;
      // Settled after cleanup unbound the thread: the head cleanup verified as released stands in for the one dismissal could not read.
      // T3 can also delete the thread with its worktree before dismissal reads it; the branch untouched at its released creation commit then speaks for itself.
      const dismissedHead = job.dismissedHead ?? job.workspaceCleanup?.head ?? await untouchedHead(project, branch, thread?.worktreePath ?? job.dismissedWorktreePath);
      if (!dismissedHead) continue;
      const cleanedBinding = (job.workspaceCleanedAt || job.workspaceCleanup) && thread?.branch === null && thread.worktreePath === null;
      if (thread && (thread.settlement !== 'settled' || thread.phase() === 'executing' || (thread.branch !== branch && !cleanedBinding) || Date.parse(thread.latestUserMessageAt ?? job.createdAt) > Date.parse(job.dismissedAt) || Date.parse(thread.latestRunCompletedAt ?? job.createdAt) > Date.parse(job.dismissedAt))) continue;
      const worktreePath = thread?.worktreePath ?? job.dismissedWorktreePath ?? job.workspaceCleanup?.path;
      if (worktreePath && existsSync(join(worktreePath, '.git'))) {
        const [head, changes] = await readAll([git(worktreePath, ['rev-parse', 'HEAD']), dirtyEntries(worktreePath)]);
        if (head !== dismissedHead || changes.length) continue;
      }
      branches.set(branch, dismissedHead); if (thread) inactiveThreads.add(thread.id); continue;
    }
    // The completed thread is inactive while idle, unresumed, and clean at its verified head.
    const release = async (head: string) => {
      if (!thread || thread.phase() === 'executing' || thread.phase() === 'waiting-on-human' || !(thread.branch === branch || (thread.branch === null && thread.worktreePath === null)) || !job.completedAt ||
          Date.parse(thread.latestUserMessageAt ?? job.createdAt) > Date.parse(job.completedAt) ||
          Date.parse(thread.latestRunCompletedAt ?? job.createdAt) > Date.parse(job.completedAt)) return;
      if (thread.worktreePath && existsSync(join(thread.worktreePath, '.git'))) {
        const [current, changes] = await readAll([git(thread.worktreePath, ['rev-parse', 'HEAD']), dirtyEntries(thread.worktreePath)]);
        if (current !== head || changes.length) return;
      }
      inactiveThreads.add(thread.id);
    };
    if (!job.prUrls.length) {
      // Closed without delivery: the branch must still be untouched at its released creation commit.
      const tip = await untouchedHead(project, branch, thread?.worktreePath);
      if (tip) { branches.set(branch, tip); await release(tip); }
      continue;
    }
    for (const url of job.prUrls) {
      if (pullRequestRef(url)?.repo !== project.githubRepo.toLowerCase()) continue;
      const pr = await mergedPullRequest(project, url, store, persist);
      if (pr.state !== 'MERGED') continue;
      // Agents may push the Forge branch under another name; the local branch tip then identifies the delivered PR.
      if (pr.headRefName !== branch && await branchTip(project, branch) !== pr.headRefOid) continue;
      branches.set(branch, pr.headRefOid); branches.set(pr.headRefName, pr.headRefOid);
      await release(pr.headRefOid);
      break;
    }
  }
  return { branches, inactiveThreads };
}

export async function verifyCleanupHead(c: Config, store: Store, tracker: Tracker, job: Job, threads: readonly RuntimeRun[], branch: string, path: string): Promise<string> {
  const project = jobProject(c, job);
  let head: string;
  if (job.kind === 'ticket' && job.prUrls.length) {
    const task = await tracker.task(job.taskId!, project.trackerProjectId);
    if (!ticketClosed(project, task, true)) throw cleanupError('check-incomplete', 'Ticket is no longer Done');
    const history = await historicalArtifacts(project, [{ ...job, state: 'complete' }], threads, branch, store);
    if (!history.branches.has(branch)) throw cleanupError('unmerged', 'Workspace head is not verified merged');
    head = history.branches.get(branch)!;
  } else {
    // Discovery and tickets closed without delivery verify their head against the release branch.
    head = job.workspaceCleanup?.head ?? await git(path, ['rev-parse', 'HEAD']);
    if (!await released(project, head)) {
      // The superseding merge may already be on the remote while the local tracking ref is still stale.
      if (!existsSync(job.reportPath) || !readCompletionReport(job).supersededBy) throw cleanupError('unmerged', 'Workspace head is not part of the release branch');
      await verifyReleasedWorkspaceHead(project, head);
    }
  }
  return head;
}
