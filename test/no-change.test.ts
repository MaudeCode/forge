import { autoSettleCommand, projectRuns, mockT3, settleFailures, v2Thread, v2Projection } from './v2-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { gitTemplate } from './git-template.ts';
import { setEnv } from './test-env.ts';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { reconcile } from '../src/scheduler.ts';
import { Store, type Job } from '../src/store.ts';
import type { Config } from '../src/config.ts';
import type { Tracker } from '../src/tracker.ts';

// A reconcile run may also clear abandoned leftovers and leave its ticket open for a new start.
const accepted = { 'superseded': 'done', 'done': 'done', 'cancelled': 'cancelled', 'complete-empty': 'done', 'missing-worktree': 'done', 'discarded-commit': 'done', 'reconcile-cleared': 'todo', 'release-checkout': 'cancelled', 'release-checkout-settled': 'cancelled' } as const;
const unmerged = 'Unmerged work remains; deliver it through a PR or report awaiting-human';
const unfinished = 'Ticket remains unfinished; keep this job awaiting-human until the blocker is resolved';
const rejected = {
  'unlabeled': unfinished,
  'still-ready': unfinished,
  'automation-disabled': unfinished,
  'held': unfinished,
  'held-complete': unfinished,
  'archived': unfinished,
  'backlog': unfinished,
  'held-settled': unfinished,
  'awaiting-human-settled': 'Choose the reproduction route',
  'settled-no-report': 'Turn ended without a completion report; inspect in T3',
  'dirty': unmerged,
  'superseded-without-proof': unmerged,
  'superseded-dirty': unmerged,
  'superseded-extra-commit': unmerged,
  'superseded-direct-release': unmerged,
  'superseded-own-branch': 'Superseding PR must come from a different branch',
  'superseded-wrong-base': 'Completed PR targets the wrong release branch',
  'superseded-open-pr': 'Completion report PR is not merged',
  'superseded-open-ticket': unfinished,
  'superseded-off-release': 'Superseding PR merge commit is not on the release branch',
  'extra-commit': 'Unmerged work remains; deliver it through a PR or report awaiting-human',
  'missing-worktree-extra-commit': 'Unmerged work remains; deliver it through a PR or report awaiting-human',
  'switched-branch-extra-commit': 'Unmerged work remains; deliver it through a PR or report awaiting-human',
  'no-work-with-pr': 'Ticket cannot finish as no-work',
  'reconcile-extra-commit': 'Unmerged work remains; deliver it through a PR or report awaiting-human',
  'switched-branch': 'Unmerged work remains; deliver it through a PR or report awaiting-human',
  'pushed-to-release': 'Unmerged work remains; deliver it through a PR or report awaiting-human',
  'pushed-to-release-then-reset': 'Unmerged work remains; deliver it through a PR or report awaiting-human',
  'pushed-to-release-fast-forward-subject-then-reset': unmerged,
  'release-checkout-pushed': unmerged,
  'missing-worktree-and-branch': 'Workspace head cannot be verified; inspect the work in T3 or report awaiting-human',
} as const;

const git = (path: string, ...args: string[]) => execFileSync('git', ['-C', path, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { encoding: 'utf8' }).trim();
const branch = 'chore/FIX-1-factory';
const copyWorkspace = gitTemplate(dir => {
  const repo = join(dir, 'repo'); mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'maintenance.auto', 'false');
  writeFileSync(join(repo, 'file'), 'released\n'); git(repo, 'add', 'file'); git(repo, 'commit', '-qm', 'released');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(repo, 'worktree', 'add', '-qb', branch, join(dir, 'tree'));
}, ['repo/.git/worktrees/tree/gitdir', 'tree/.git']);

for (const scenario of [...Object.keys(accepted), ...Object.keys(rejected)] as (keyof typeof accepted | keyof typeof rejected)[]) {
  test(`ticket closed without delivery: ${scenario}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-no-change-')), repo = join(dir, 'repo'), tree = join(dir, 'tree');
    copyWorkspace(dir);
    // Process and terminal guards have real lsof coverage in workspace-cleanup-fixture.
    setEnv(t, 'PATH', `${join(import.meta.dirname, 'fixtures/no-processes')}:${process.env.PATH}`);
    const store = new Store(join(dir, 'state'));
    const project = { trackerProjectId: 'project', runtimeProjectId: 't3-project', repoPath: repo, githubRepo: 'fixture/repo', baseBranch: 'main', readyStatuses: ['todo'], doneStatuses: ['done'] };
    const c = { monitoringTimeoutMinutes: 30, kanvil: { workspaceId: 'workspace' }, projects: [project] } as unknown as Config;
    const job: Job = { id: 'job', kind: scenario.startsWith('reconcile') ? 'reconcile' : 'ticket', projectId: 'project', taskId: 'task', ticketKey: 'FIX-1', threadId: 'thread', messageId: 'initial', createdAt: '2026-01-01T00:00:00Z', completedAt: null, state: 'waiting', reason: 'Ticket cannot finish as no-work', lastPersonalActivity: null, reportPath: join(dir, 'report.json'), prUrls: [], command: { workspaceStrategy: { type: 'worktree', branch } } };
    const thread = v2Thread({ id: job.threadId, projectId: project.runtimeProjectId, branch, worktreePath: tree, status: 'completed' });
    if (scenario.includes('settled')) thread.settledOverride = 'settled';
    const superseded = scenario.startsWith('superseded');
    const report = { ...(superseded && scenario !== 'superseded-without-proof' ? { supersededBy: 'https://github.com/fixture/repo/pull/2' } : {}), jobId: job.id, status: ['complete-empty', 'held-complete'].includes(scenario) ? 'complete' : 'no-work', reason: 'Already delivered on main; evidence recorded on the ticket', prUrls: scenario === 'no-work-with-pr' ? ['https://github.com/fixture/repo/pull/1'] : [], createdTaskIds: [] };
    if (scenario.startsWith('release-checkout')) report.reason = 'Cancelled by the owner; no delivery';
    if (scenario === 'awaiting-human-settled') { report.status = 'awaiting-human'; report.reason = 'Choose the reproduction route'; }
    if (scenario !== 'settled-no-report') writeFileSync(job.reportPath, JSON.stringify(report));
    const status = scenario in accepted ? accepted[scenario as keyof typeof accepted] : scenario === 'backlog' ? 'backlog' : ['still-ready', 'unlabeled', 'automation-disabled', 'held', 'held-complete', 'held-settled', 'archived', 'superseded-open-ticket'].includes(scenario) ? 'todo' : 'done';
    const kanvil = { config: c.tracker, task: async () => ({ id: 'task', projectId: 'project', number: 1, title: 'Fixture', createdAt: job.createdAt, priority: 'low', status, automationReady: scenario !== 'automation-disabled', holdReason: scenario.startsWith('held') ? 'Decision pending' : null, archived: scenario === 'archived', labels: [{ name: 'med' }, ...(scenario === 'unlabeled' ? [] : [{ name: 'sf' }])] }) } as unknown as Tracker;
    const threads = [thread], refused = settleFailures(t);
    const t3 = mockT3({ shell: async () => ({ threads }), request: async () => ({ projection: v2Projection(thread) }), terminals: async () => [],
      dispatch: async (command: any) => {
        if (command.type === 'thread.auto-settle') { autoSettleCommand.parse(command); return; }
        assert.equal(command.type, 'thread.metadata.update'); thread.worktreePath = null; thread.branch = null;
      } });
    try {
      if (superseded) {
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        // Leave the discarded implementation in the reflog after checking out the independent merge.
        writeFileSync(join(tree, 'file'), 'abandoned work\n'); git(tree, 'commit', '-qam', 'abandoned implementation');
        if (scenario === 'superseded-direct-release') git(repo, 'merge', '-q', '--ff-only', branch);
        writeFileSync(join(repo, 'replacement'), 'independently delivered\n');
        git(repo, 'add', 'replacement'); git(repo, 'commit', '-qm', 'superseding PR');
        const merge = git(repo, 'rev-parse', 'HEAD');
        git(repo, 'remote', 'add', 'origin', repo);
        if (scenario === 'superseded-off-release') git(repo, 'reset', '-q', '--hard', 'HEAD^');
        // Keep the tracking ref behind to exercise both reconciliation and cleanup against the remote.
        git(tree, 'reset', '-q', '--hard', merge);
        const open = scenario === 'superseded-open-pr';
        const metadata = {
          state: open ? 'OPEN' : 'MERGED', headRefName: scenario === 'superseded-own-branch' ? branch : 'fix/independent',
          baseRefName: scenario === 'superseded-wrong-base' ? 'other' : 'main', mergeCommit: open ? null : { oid: merge },
        };
        writeFileSync(join(bin, 'gh'), `#!/bin/sh
case "$1 $2 $3 $4 $5" in
  'pr view 2 --repo fixture/repo') printf '%s\\n' '${JSON.stringify(metadata)}';;
  *) exit 1;;
esac
`, { mode: 0o755 });
        setEnv(t, 'PATH', `${bin}:${process.env.PATH}`);
      }
      if (scenario === 'dirty' || scenario === 'superseded-dirty') writeFileSync(join(tree, 'untracked'), 'keep me');
      if (scenario.endsWith('extra-commit')) { writeFileSync(join(tree, 'file'), 'new work\n'); git(tree, 'commit', '-qam', 'unmerged'); }
      if (scenario.startsWith('switched-branch')) git(tree, 'switch', '-qc', 'other', 'main');
      if (scenario.startsWith('missing-worktree')) { git(repo, 'worktree', 'remove', tree); thread.worktreePath = null; }
      if (scenario.startsWith('pushed-to-release')) {
        // A commit subject can read like a fast-forward; its reflog entry is still a commit.
        writeFileSync(join(tree, 'file'), 'unreviewed\n'); git(tree, 'commit', '-qam', scenario.includes('fast-forward') ? 'sync: Fast-forward' : 'unreviewed'); git(repo, 'update-ref', 'refs/remotes/origin/main', git(tree, 'rev-parse', 'HEAD'));
        if (scenario.endsWith('reset')) git(tree, 'reset', '-q', '--hard', 'HEAD~1');
      }
      // Visit an independent release commit, discard a private attempt on it and return to the creation commit.
      if (scenario.startsWith('release-checkout')) {
        const created = git(tree, 'rev-parse', 'HEAD');
        writeFileSync(join(repo, 'independent'), 'merged elsewhere\n'); git(repo, 'add', 'independent'); git(repo, 'commit', '-qm', 'independent merge');
        git(repo, 'update-ref', 'refs/remotes/origin/main', git(repo, 'rev-parse', 'HEAD'));
        git(tree, 'reset', '-q', '--hard', 'origin/main');
        writeFileSync(join(tree, 'file'), 'attempt\n'); git(tree, 'commit', '-qam', 'attempt');
        if (scenario.endsWith('pushed')) git(repo, 'update-ref', 'refs/remotes/origin/main', git(tree, 'rev-parse', 'HEAD'));
        git(tree, 'reset', '-q', '--hard', created);
      }
      if (scenario === 'discarded-commit') { writeFileSync(join(tree, 'file'), 'diagnostics\n'); git(tree, 'commit', '-qam', 'scratch'); git(tree, 'reset', '-q', '--hard', 'HEAD~1'); }
      if (scenario === 'missing-worktree-and-branch') git(repo, 'branch', '-D', branch);
      store.save(job);
      await reconcile(c, store, t3, kanvil, projectRuns(threads));
      const saved = store.jobs()[0];
      if (scenario in accepted) {
        // A thread the owner settled first finishes as dismissed, with no operator wait.
        if (scenario.endsWith('settled')) assert.deepEqual([saved.state, saved.reason, saved.prUrls], ['dismissed', 'Dismissed by settling the task in T3', []]);
        else {
          assert.deepEqual([saved.state, saved.reason, saved.prUrls], ['complete', report.reason, []], 'a verified no-change outcome finishes the job');
          assert.ok(saved.completedAt);
        }
        // The existing cleanup cycle then removes the clean, released workspace.
        for (let i = 0; i < 3; i++) await reconcile(c, store, t3, kanvil, projectRuns(threads));
        assert.equal(store.jobs()[0].workspaceCleanupError, undefined);
        assert.ok(store.jobs()[0].workspaceCleanedAt);
        assert.equal(existsSync(tree), false);
      } else {
        assert.deepEqual([saved.state, saved.reason], ['waiting', rejected[scenario as keyof typeof rejected]], 'unverified closure stays parked with a specific reason');
        assert.equal(saved.completedAt, null);
        if (!scenario.startsWith('missing-worktree')) assert.equal(existsSync(tree), true);
      }
      assert.deepEqual(refused, [], 'no settle command was refused');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
}
