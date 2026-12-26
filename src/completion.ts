// Evidence shared by reconciliation, duplicate detection and workspace cleanup.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import type { Config, Project } from './config.ts';
import { branchTip, historicalArtifacts, readMergedPullRequest, released, remoteReleaseTip, untouchedHead, verifyMerged, verifyReleasedWorkspaceHead } from './git-verify.ts';
import { pullRequestRef } from './github-client.ts';
import { safeError } from './log.ts';
import type { RuntimeRun } from './runtime.ts';
import { assignedBranch, type Job, type Store } from './store.ts';
import type { Ticket, Tracker } from './tracker.ts';
import { cleanupError, git } from './workspace.ts';

export { historicalArtifacts, untouchedHead, verifyReleasedWorkspaceHead } from './git-verify.ts';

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
export function currentReport(job: Job, t?: RuntimeRun): boolean {
  if (!existsSync(job.reportPath)) return false;
  if (!t) return true;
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
export function readCompletionReport(job: Job, thread?: RuntimeRun) {
  if (!currentReport(job, thread)) throw new MissingCompletionReport('Turn ended without a completion report; inspect in T3');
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

export async function verifyCleanupHead(c: Config, store: Store, tracker: Tracker, job: Job, threads: readonly RuntimeRun[], branch: string, path: string): Promise<string> {
  const project = jobProject(c, job);
  let head: string;
  if (job.prUrls.length && ['ticket', 'repair', 'reconcile'].includes(job.kind)) {
    if (job.kind === 'ticket') {
      const task = await tracker.task(job.taskId!, project.trackerProjectId);
      if (!ticketClosed(project, task, true)) throw cleanupError('check-incomplete', 'Ticket is no longer Done');
    }
    const history = await historicalArtifacts(project, [{ ...job, state: 'complete' }], threads, branch, store);
    if (!history.branches.has(branch)) throw cleanupError('unmerged', 'Workspace head is not verified merged');
    head = history.branches.get(branch)!;
  } else {
    // Runs without a delivery PR verify their head against the release branch.
    head = job.workspaceCleanup?.head ?? await git(path, ['rev-parse', 'HEAD']);
    if (!await released(project, head)) {
      // The superseding merge may already be on the remote while the local tracking ref is still stale.
      if (!existsSync(job.reportPath) || !readCompletionReport(job).supersededBy) throw cleanupError('unmerged', 'Workspace head is not part of the release branch');
      await verifyReleasedWorkspaceHead(project, head);
    }
  }
  return head;
}
