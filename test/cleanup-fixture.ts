import { mockT3, v2Thread, v2Projection } from './v2-fixture.ts';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { manageCleanup, inspectCleanup } from '../src/cleanup.ts';
import { Store, type Job } from '../src/store.ts';
import type { Config } from '../src/config.ts';
import type { Tracker } from '../src/tracker.ts';
import { gitTemplate } from './git-template.ts';

const copyWorkspace = gitTemplate(dir => {
  const repo = join(dir, 'repo'); mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
  git('init', '-q', '-b', 'main'); git('config', 'maintenance.auto', 'false'); writeFileSync(join(repo, '.gitignore'), 'ignored\n'); writeFileSync(join(repo, 'file'), 'released\n'); git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'released');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD'); git('remote', 'add', 'origin', repo); git('worktree', 'add', '-qb', 'feat/FIX-1', join(dir, 'tree'));
}, ['repo/.git/config', 'repo/.git/worktrees/tree/gitdir', 'tree/.git']);
export function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-manager-'))), repo = join(dir, 'repo'), path = join(dir, 'tree'); copyWorkspace(dir);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  let store = new Store(join(dir, 'state'));
  const c = { enabled: false, monitoringTimeoutMinutes: 30, projects: [{ trackerProjectId: 'p', runtimeProjectId: 't3', repoPath: repo, baseBranch: 'main', doneStatuses: ['done'] }] } as Config;
  let threads: ReturnType<typeof v2Thread>[] = [], removeCalls = 0, detachCalls = 0, unknown = false, queued = false, removeError = false, lostAfter = false;
  let onShell: (() => void) | undefined, terminalList: any[] = []; const closes: { threadId: string; terminalId: string }[] = [];
  const t3 = mockT3({ shell: async () => { onShell?.(); if (unknown) throw { _tag: 'EnvironmentAuthorizationError', detail: 'Missing terminal:read scope' }; return { threads, projects: [{ id: 't3', workspaceRoot: repo }] }; },
    request: async (url: string) => ({ projection: v2Projection(threads.find(t => url.includes(`/threads/${t.id}/`))!, { runs: queued ? [{ status: 'queued' }] : [], runtimeRequests: [], messages: [], providerThreads: [], subagents: [] }) }),
    terminals: async () => terminalList, closeTerminal: async (threadId: string, terminalId: string) => { closes.push({ threadId, terminalId }); terminalList = terminalList.filter(t => t.terminalId !== terminalId); }, dispatch: async (command: any) => { detachCalls++; const thread = threads.find(t => t.id === command.threadId)!; assert.equal(command.expectedWorktreePath, thread.worktreePath); thread.worktreePath = thread.branch = null; },
  });
  // Removal moves the directory aside; the fixture counts and fails that move the way a lost RPC response used to.
  const realRename = fs.promises.rename;
  fs.promises.rename = async (from, to) => { removeCalls++; if (removeError) throw new Error('Removal failed'); await realRename(from, to); if (lostAfter) { git('worktree', 'prune'); throw new Error('Result lost after removal'); } };
  const kanvil = { task: async () => ({ id: 'task', projectId: 'p', number: 1, title: 'Fixture', createdAt: '2026-01-01T00:00:00Z', priority: 'low', status: 'done' }) } as unknown as Tracker;
  const boundary = { processes: async () => ['/unrelated'] };
  const target = { projectId: 'p', path };
  const inspect = () => inspectCleanup(c, store, t3, kanvil, { ...target, size: true }, boundary);
  const review = () => manageCleanup(c, store, t3, kanvil, { type: 'review', ...target }, 'fixture operator', boundary);
  const force = (r: any, id = randomUUID()) => manageCleanup(c, store, t3, kanvil, { type: 'force', id, reviewId: r.reviewId, confirmation: path, reason: 'Discard reviewed fixture work' }, 'fixture operator', boundary);
  const job = (): Job => ({ id: 'job', kind: 'discovery', projectId: 'p', taskId: null, ticketKey: null, threadId: 'owner', messageId: 'initial', createdAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-02T00:00:00Z', state: 'complete', reason: 'Finished', reportPath: join(dir, 'report.json'), lastPersonalActivity: null, prUrls: [], command: { workspaceStrategy: { branch: 'feat/FIX-1' } }, thread: { title: '', status: 'completed', branch: 'feat/FIX-1', worktreePath: path, updatedAt: '2026-01-01T00:00:00Z', pending: null, background: [] } });
  return { dir, repo, path, c, target, git, t3, kanvil, boundary, inspect, review, force, job,
    get store() { return store; }, get calls() { return [removeCalls, detachCalls]; },
    owners: (n = 1) => { threads = Array.from({ length: n }, (_, i) => v2Thread({ id: i ? `owner${i}` : 'owner', projectId: 't3', worktreePath: path, branch: 'feat/FIX-1' })); return threads; },
    inventoryRecords: (count: number) => {
      threads = Array.from({ length: count }, (_, i) => v2Thread({ id: `inventory-${i}`, projectId: 't3', worktreePath: join(dir, `inventory-${i}`), branch: `feat/FIX-${i + 10}` }));
      for (const thread of threads) store.save({ ...job(), id: thread.id, threadId: thread.id, thread: { ...job().thread!, worktreePath: thread.worktreePath } });
    },
    terminal: (busy: boolean) => { terminalList = [{ threadId: 'owner', terminalId: 'setup-shell', cwd: path, worktreePath: path, status: 'running', pid: 1, hasRunningSubprocess: busy, label: 'fish', updatedAt: '2026-01-01T00:00:00Z' }]; }, closes,
    unknown: () => { unknown = true; }, queued: () => { queued = true; }, lost: () => { removeError = true; }, lostAfter: () => { lostAfter = true; }, race: (fn: () => void) => { onShell = fn; },
    restart: () => { store.close(); store = new Store(join(dir, 'state')); },
    close: () => { fs.promises.rename = realRename; store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}
