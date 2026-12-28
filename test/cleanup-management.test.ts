import { v2Thread } from './v2-fixture.ts';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { manageCleanup, reclaimUnusedWorkspace, refreshCleanupCatalog } from '../src/cleanup.ts';
import { canonicalPath, inspectWorkspace, removeWorkspace, usesWorkspace } from '../src/workspace.ts';
import { fixture } from './cleanup-fixture.ts';

test('workspace checks preserve path membership when a sampled process directory disappears', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-cwd-')));
  const workspace = join(root, 'tree'), alias = join(root, 'alias'), cwd = join(alias, 'child');
  const resolve = fs.realpathSync;
  try {
    mkdirSync(workspace);
    symlinkSync(workspace, alias);
    mkdirSync(cwd);
    t.mock.method(fs, 'realpathSync', (path: string) => {
      if (path === cwd) fs.rmdirSync(cwd);
      return resolve(path);
    });
    syncBuiltinESMExports();
    assert.equal(usesWorkspace(cwd, join(root, 'other')), false);
    mkdirSync(cwd);
    assert.equal(usesWorkspace(cwd, workspace), true);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const code of ['EACCES', 'EPERM', 'ENOTDIR', 'ELOOP']) test(`sampled cwd ${code} preserves only matching workspaces`, async t => {
  const f = fixture(), realpath = fs.realpathSync;
  const unrelated = join(f.dir, 'other'), child = join(f.path, 'child');
  try {
    t.mock.method(fs, 'realpathSync', (path: string) => {
      if (path === unrelated || path === child) throw Object.assign(new Error(code), { code });
      return realpath(path);
    });
    syncBuiltinESMExports();
    f.boundary.processes = async () => [unrelated, child];
    const detail = await f.inspect();
    assert.equal(detail.processCount, 1, detail.checks.find(check => check.name === 'Process working directories')?.detail);
    assert.throws(() => canonicalPath(child), { code });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    f.close();
  }
});

test('unused reclaim excludes a competing cleanup during process inspection', async () => {
  const f = fixture(); try {
    fs.utimesSync(f.path, 1, 1);
    await refreshCleanupCatalog(f.c, f.store, f.t3);
    const acquired: boolean[] = [];
    f.boundary.processes = async () => {
      const release = f.store.tryLock(`path:${f.path}`);
      acquired.push(!!release);
      release?.();
      return ['/unrelated'];
    };
    await reclaimUnusedWorkspace(f.c, f.store, f.t3, f.kanvil, new Set(), f.boundary);
    assert.ok(acquired.length > 0);
    assert.equal(acquired.includes(true), false, 'foreground cleanup acquired the path during inspection');
    assert.equal(f.calls[0], 1);
  } finally { f.close(); }
});

for (const scenario of ['dirty', 'ignored', 'unmerged', 'orphan', 'shared', 'missing', 'resumed'] as const) test(`force review and confirmed removal: ${scenario}`, async () => {
  const f = fixture(); try {
    if (scenario === 'resumed') { const [owner] = f.owners(); f.store.save(f.job()); owner.latestUserMessageAt = '2026-01-03T00:00:00Z'; }
    if (scenario === 'dirty') writeFileSync(join(f.path, 'file'), 'discard\n');
    if (scenario === 'ignored') writeFileSync(join(f.path, 'ignored'), 'secret content never returned');
    if (scenario === 'unmerged') { writeFileSync(join(f.path, 'file'), 'new\n'); execFileSync('git', ['-C', f.path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', 'unmerged']); }
    if (scenario === 'shared') f.owners(2);
    if (scenario === 'missing') rmSync(f.path, { recursive: true });
    const r = await f.review(); assert.equal(r.forceAllowed, true, JSON.stringify(r.checks)); assert.ok(r.overridden.length);
    assert.ok(!JSON.stringify(r).includes('secret content never returned'));
    const branchHead = f.git('rev-parse', 'refs/heads/feat/FIX-1'), id = randomUUID();
    const result = await f.force(r, id); assert.equal(result.state, 'confirmed', JSON.stringify(result));
    assert.equal(result.outcomes[0].physicalRemoval, scenario !== 'missing');
    assert.equal(result.outcomes[0].message, scenario === 'missing' ? 'already-absent' : 'removed');
    assert.equal(existsSync(f.path), false); assert.ok(!f.git('worktree', 'list', '--porcelain').includes(f.path));
    assert.equal(f.git('rev-parse', 'refs/heads/feat/FIX-1'), branchHead, 'branch ref preserved');
    f.restart(); assert.deepEqual(await f.force(r, id), result); assert.equal(f.calls[0], scenario === 'missing' ? 0 : 1, 'an absent directory is never moved');
  } finally { f.close(); }
});

for (const scenario of ['active', 'queued', 'unknown', 'process', 'primary', 'symlink', 'unassigned-leftover', 'changed-content', 'changed-head', 'changed-binding', 'new-subagent', 'changed-command', 'changed-command-legacy-row'] as const) test(`force refuses unsafe or stale review: ${scenario}`, async () => {
  const f = fixture(); try {
    if (scenario.startsWith('changed-command')) f.store.save(f.job());
    // A job the previous schema wrote, with its command inside the row; reopening migrates it.
    if (scenario.endsWith('legacy-row')) {
      f.store.db.prepare("UPDATE jobs SET data=? WHERE id='job'").run(JSON.stringify(f.job()));
      f.store.db.exec("DROP TABLE job_commands; DELETE FROM metadata WHERE key = 'jobCommandsVersion'"); f.restart();
    }
    const owners = f.owners(), r = await f.review(); assert.equal(r.forceAllowed, true);
    if (scenario.startsWith('changed-command')) { const j = f.store.job('job')!; j.command = { workspaceStrategy: { branch: 'feat/FIX-1' }, commandId: 'another-launch' }; f.store.save(j); }
    if (scenario === 'active') { owners[0].activeRunId = 'new-run'; owners[0].status = 'running'; }
    if (scenario === 'queued') f.queued();
    if (scenario === 'unknown') f.unknown();
    if (scenario === 'process') f.boundary.processes = async () => [f.path];
    if (scenario === 'primary') { const p = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'review', projectId: 'p', path: f.repo }, 'fixture', f.boundary); assert.equal(p.forceAllowed, false); return; }
    if (scenario === 'symlink') { f.git('worktree', 'remove', f.path); symlinkSync(f.repo, f.path); }
    // A directory without Git metadata that no Factory job recorded is not a worktree, however much it resembles an interrupted removal.
    if (scenario === 'unassigned-leftover') { f.git('worktree', 'remove', f.path); mkdirSync(f.path); writeFileSync(join(f.path, 'notes'), 'irreplaceable'); const p = await f.review(); assert.equal(p.forceAllowed, false); assert.ok(existsSync(join(f.path, 'notes'))); return; }
    if (scenario === 'changed-content') writeFileSync(join(f.path, 'ignored'), 'changed');
    if (scenario === 'changed-head') { writeFileSync(join(f.path, 'file'), 'new'); execFileSync('git', ['-C', f.path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', 'new']); }
    if (scenario === 'changed-binding') owners[0].updatedAt = '2026-01-03T00:00:00Z';
    if (scenario === 'new-subagent') { let reads = 0; f.race(() => { if (++reads === 3) owners.push(v2Thread({ id: 'new-child', projectId: 't3', lineage: { parentThreadId: 'owner', relationshipToParent: 'subagent' }, status: 'running', activeRunId: 'child' })); }); }
    const result = await f.force(r); assert.notEqual(result.state, 'confirmed'); assert.equal(f.calls[0], 0);
  } finally { f.close(); }
});

test('uncertain removal is durable and cannot be repeated with another request ID', async () => {
  const f = fixture(); try {
    const r = await f.review(); f.lost(); const result = await f.force(r); assert.equal(result.state, 'uncertain');
    f.restart(); const retry = await f.force(await f.review()); assert.equal(retry.state, 'failed'); assert.equal(f.calls[0], 1);
    assert.match(retry.outcomes[0].message, /uncertain/); assert.ok(existsSync(f.path));
  } finally { f.close(); }
});

test('normal retry bypasses repaired authorization cooldown and uses the normal verifier without dispatching', async () => {
  const f = fixture(); try {
    f.owners(); const job = f.job(); job.workspaceCleanupBlockedAt = new Date().toISOString(); job.workspaceCleanupError = 'Missing terminal:read'; f.store.save(job);
    const result = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'remove', id: randomUUID(), targets: [f.target], reason: 'Authorization repaired' }, 'fixture', f.boundary);
    assert.equal(result.state, 'confirmed', JSON.stringify(result)); assert.equal(result.outcomes[0].physicalRemoval, true); assert.ok(f.store.job('job')?.workspaceCleanedAt);
    assert.deepEqual(f.calls, [1, 1]); assert.equal(f.c.enabled, false);
  } finally { f.close(); }
});

test('inspection cancellation cannot persist a force plan or mutate a worktree', async () => {
  const f = fixture(); try {
    const abort = new AbortController(); abort.abort();
    await assert.rejects(manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'review', ...f.target }, 'fixture', { ...f.boundary, signal: abort.signal }), /abort/i);
    assert.deepEqual(f.calls, [0, 0]); assert.equal(f.store.cleanupActions().length, 0);
  } finally { f.close(); }
});

test('fresh inspection finalizes an uncertain already-absent result without repeating removal or claiming recovered bytes', async () => {
  const f = fixture(); try {
    const r = await f.review(); f.lostAfter(); const result = await f.force(r);
    assert.equal(result.state, 'uncertain'); assert.equal(existsSync(f.path), false);
    f.restart(); await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'inspect', ...f.target }, 'fixture', f.boundary);
    const confirmed = f.store.cleanupAction(result.id)!; assert.equal(confirmed.state, 'confirmed'); assert.equal(confirmed.outcomes[0].physicalRemoval, false); assert.equal(confirmed.outcomes[0].freeSpaceChange, null); assert.equal(f.calls[0], 1);
  } finally { f.close(); }
});

test('normal removal refuses queued work hidden by a settled shell', async () => {
  const f = fixture(); try {
    f.owners(); f.store.save(f.job()); f.queued();
    const result = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'remove', id: randomUUID(), targets: [f.target], reason: 'Normal verifier must inspect the bounded queue' }, 'fixture', f.boundary);
    assert.equal(result.state, 'failed'); assert.match(result.outcomes[0].message, /queued|pending/); assert.equal(f.calls[0], 0); assert.ok(existsSync(f.path));
  } finally { f.close(); }
});

test('inspection projects activity summaries without raw request, background or terminal payloads', async () => {
  const f = fixture(); try {
    const [owner] = f.owners();
    owner.pendingRuntimeRequest = { kind: 'approval', createdAt: owner.updatedAt, payload: 'private request payload' };
    owner.pendingBackgroundTasks = [{ taskId: 'task', kind: 'command', input: 'private command input' }];
    f.t3.terminals = async () => [{ threadId: owner.id, terminalId: 'terminal', status: 'running', cwd: f.path, worktreePath: f.path, pid: 12, hasRunningSubprocess: true, updatedAt: owner.updatedAt, label: 'private terminal label' }];
    const detail = await f.inspect(); assert.equal(detail.forceAllowed, false);
    const serialized = JSON.stringify(detail); assert.ok(!serialized.includes('private request payload')); assert.ok(!serialized.includes('private command input')); assert.ok(!serialized.includes('private terminal label'));
  } finally { f.close(); }
});

test('batch normal removal retains failed dirty work and independently confirms the next selected worktree', async () => {
  const f = fixture(); try {
    const owners = f.owners(), other = join(f.dir, 'other-tree');
    f.git('worktree', 'add', '-qb', 'feat/FIX-2', other);
    owners.push(v2Thread({ id: 'owner2', projectId: 't3', worktreePath: other, branch: 'feat/FIX-2' }));
    const first = f.job(), second = { ...f.job(), id: 'job2', threadId: 'owner2', command: { workspaceStrategy: { branch: 'feat/FIX-2' } }, thread: { ...first.thread!, worktreePath: other, branch: 'feat/FIX-2' } };
    f.store.save(first); f.store.save(second); writeFileSync(join(f.path, 'file'), 'keep this dirty work');
    const result = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'remove', id: randomUUID(), targets: [f.target, { projectId: 'p', path: other }], reason: 'Review per-item outcomes' }, 'fixture', f.boundary);
    assert.equal(result.state, 'failed'); assert.deepEqual(result.outcomes.map((o: any) => o.state), ['failed', 'confirmed']);
    assert.ok(existsSync(f.path)); assert.equal(existsSync(other), false); assert.ok(f.store.job('job2')?.workspaceCleanedAt); assert.equal(f.calls[0], 1);
  } finally { f.close(); }
});

test('an uncertain batch holds only targets with an unresolved outcome', async () => {
  const f = fixture(); try {
    const at = new Date().toISOString(), other = join(f.dir, 'uncertain-tree');
    f.store.saveCleanupAction({ id: randomUUID(), input: {}, operator: 'fixture', reason: 'Mixed batch', state: 'uncertain', requestedAt: at, updatedAt: at,
      targets: [f.target, { projectId: 'p', path: other }], outcomes: [{ path: f.path, state: 'failed', message: 'Preflight refused without a mutation' }, { path: other, state: 'uncertain', message: 'Transport response lost' }] });
    const action = await f.force(await f.review());
    assert.equal(action.state, 'confirmed', 'a known failed target can be reviewed again without replaying the uncertain target');
    assert.equal(f.calls[0], 1); assert.equal(f.store.cleanupActions().find(a => a.reason === 'Mixed batch')?.state, 'uncertain');
  } finally { f.close(); }
});

test('physical inspection respects its own deadline when no caller signal is provided', async t => {
  const f = fixture(); try {
    const deadline = new AbortController(); deadline.abort();
    t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    await assert.rejects(inspectWorkspace(f.repo, f.path, true), /abort/i, 'an expired inspection deadline must refuse the read even outside the review planner');
    assert.ok(existsSync(f.path)); assert.deepEqual(f.calls, [0, 0]);
  } finally { f.close(); }
});


test('read-only checks summarize ignored directories without expanding every dependency file', async () => {
  const f = fixture(); try {
    const ignored = join(f.path, 'ignored'); mkdirSync(ignored);
    for (let i = 0; i < 18000; i++) writeFileSync(join(ignored, `${i}-${'x'.repeat(230)}`), '');
    await assert.doesNotReject(async () => {
      const workspace = await inspectWorkspace(f.repo, f.path);
      assert.equal(workspace.ignored, 1, 'the ignored dependency directory is one summarized entry');
      assert.deepEqual(workspace.changes, [{ kind: '!!', path: 'ignored/' }]);
      assert.ok(workspace.status, 'normal removal still preserves ignored contents');
    }, 'a cheap check must not fail because an ignored dependency tree exceeds Git output limits');
  } finally { f.close(); }
});


for (const scenario of ['ignored-only', 'tracked-change', 'untracked-change', 'queued', 'resumed'] as const) test(`normal cleanup with ignored files: ${scenario}`, async () => {
  const f = fixture(); try {
    const [owner] = f.owners(); f.store.save(f.job());
    writeFileSync(join(f.path, 'ignored'), 'ignored local data is explicitly disposable');
    if (scenario === 'tracked-change') writeFileSync(join(f.path, 'file'), 'keep tracked work');
    if (scenario === 'untracked-change') writeFileSync(join(f.path, 'new-file'), 'keep untracked work');
    if (scenario === 'queued') f.queued();
    if (scenario === 'resumed') owner.latestUserMessageAt = '2026-01-03T00:00:00Z';
    const result = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'remove', id: randomUUID(), targets: [f.target], reason: 'Normal cleanup includes ignored files' }, 'fixture', f.boundary);
    assert.equal(result.state, scenario === 'ignored-only' ? 'confirmed' : 'failed', JSON.stringify(result));
    assert.equal(existsSync(f.path), scenario !== 'ignored-only');
    assert.equal(f.calls[0], scenario === 'ignored-only' ? 1 : 0);
  } finally { f.close(); }
});

for (const tracked of [true, false]) test(`ignored-only removal rechecks ${tracked ? 'tracked' : 'untracked'} changes after the final activity callback`, async () => {
  const f = fixture(); try {
    writeFileSync(join(f.path, 'ignored'), 'discard ignored files only');
    await assert.rejects(removeWorkspace(f.repo, f.path, false, async () => {
      writeFileSync(join(f.path, tracked ? 'file' : 'new-work'), 'new work must survive');
    }), /dirty|changed|untracked/i);
    assert.ok(existsSync(f.path)); assert.equal(f.calls[0], 0);
  } finally { f.close(); }
});


test('disposable ignored contents do not invalidate an explicit deletion review or require a full dependency hash', async () => {
  const f = fixture(); try {
    f.owners(); mkdirSync(join(f.path, 'ignored')); writeFileSync(join(f.path, 'ignored', 'cache'), 'old ignored data');
    const review = await f.review(); assert.equal(review.forceAllowed, true);
    writeFileSync(join(f.path, 'ignored', 'cache'), 'new ignored data'); writeFileSync(join(f.path, 'ignored', 'another'), 'disposable');
    const result = await f.force(review);
    assert.equal(result.state, 'confirmed', 'ignored data is disposable under the approved policy');
    assert.equal(existsSync(f.path), false);
    assert.equal(review.size.bytes, null, 'a skipped ignored tree must not produce a falsely complete size estimate');
  } finally { f.close(); }
});

test('automatic maintenance retry reports a deleted completion thread as a blocker instead of claiming maintenance advanced', async () => {
  const f = fixture(); try {
    f.store.save(f.job());
    const result = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'retry', id: randomUUID(), targets: [f.target], reason: 'A missing completion thread prevents automatic maintenance' }, 'fixture', f.boundary);
    assert.equal(result.state, 'failed', 'missing ownership evidence cannot report successful progress');
    assert.match(result.outcomes[0].message, /completion thread.*unavailable/i); assert.ok(existsSync(f.path)); assert.deepEqual(f.calls, [0, 0]);
  } finally { f.close(); }
});

test('a maintenance step that leaves the worktree present is pending, never confirmed removal', async () => {
  const f = fixture(); try {
    f.owners(); f.store.save(f.job());
    const result = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'retry', id: randomUUID(), targets: [f.target], reason: 'Advance one step' }, 'fixture', f.boundary);
    assert.equal(result.state, 'pending', 'a successful step is not successful physical removal');
    assert.equal(result.outcomes[0].state, 'pending'); assert.equal(result.outcomes[0].physicalRemoval, false); assert.ok(existsSync(f.path));
  } finally { f.close(); }
});


for (const scenario of ['orphan', 't3-only', 'shared-idle', 'factory-without-report', 'factory-without-ticket', 'ignored', 'tracked', 'untracked', 'unmerged', 'remote-diverged', 'unknown', 'active', 'queued', 'process', 'resumed', 'resumed-after-detach', 'dirty-after-detach', 'uncertain-removal'] as const) test(`manual unused cleanup verifies Git and live state regardless of Factory ownership: ${scenario}`, async () => {
  const f = fixture(); try {
    const owners = scenario === 'orphan' || scenario === 'remote-diverged' ? [] : f.owners(scenario === 'shared-idle' ? 2 : 1);
    if (scenario.startsWith('factory-') || scenario === 'resumed') {
      const job = f.job(); if (scenario === 'factory-without-ticket') { job.kind = 'ticket'; job.taskId = 'deleted'; f.kanvil.task = async () => { throw new Error('task not found'); }; } f.store.save(job);
    }
    if (scenario === 'ignored') writeFileSync(join(f.path, 'ignored'), 'explicitly disposable');
    if (scenario === 'tracked') writeFileSync(join(f.path, 'file'), 'preserve tracked work');
    if (scenario === 'untracked') writeFileSync(join(f.path, 'untracked'), 'preserve new work');
    if (scenario === 'unmerged') { writeFileSync(join(f.path, 'file'), 'unmerged work'); execFileSync('git', ['-C', f.path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', 'unmerged']); }
    if (scenario === 'remote-diverged') {
      f.git('checkout', '--orphan', 'replacement'); f.git('rm', '-rf', '.'); writeFileSync(join(f.repo, 'replacement'), 'replacement release'); f.git('add', '.'); f.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'replacement'); f.git('branch', '-f', 'main', 'HEAD');
      assert.notEqual(f.git('rev-parse', 'main'), f.git('rev-parse', 'refs/remotes/origin/main'), 'the remote release differs from the stale local tracking ref');
    }
    if (scenario === 'unknown') f.unknown();
    if (scenario === 'active') { owners[0].activeRunId = 'active'; owners[0].status = 'running'; }
    if (scenario === 'queued') f.queued();
    if (scenario === 'process') f.boundary.processes = async () => [f.path];
    if (scenario === 'resumed') owners[0].latestUserMessageAt = '2026-01-03T00:00:00Z';
    if (scenario === 'resumed-after-detach' || scenario === 'dirty-after-detach') f.race(() => {
      if (owners[0].worktreePath !== null) return;
      if (scenario === 'resumed-after-detach') owners[0].latestUserMessageAt = '2026-01-03T00:00:00Z';
      else writeFileSync(join(f.path, 'file'), 'late work must survive');
    });
    if (scenario === 'uncertain-removal') f.lost();
    const allowed = ['orphan', 't3-only', 'shared-idle', 'factory-without-report', 'factory-without-ticket', 'ignored'].includes(scenario);
    const branchHead = f.git('rev-parse', 'refs/heads/feat/FIX-1'), id = randomUUID();
    const input = { type: 'remove', id, targets: [f.target], reason: 'Delete verified unused worktrees regardless of Factory ownership' };
    const result = await manageCleanup(f.c, f.store, f.t3, f.kanvil, input, 'fixture', f.boundary);
    assert.equal(result.state, allowed ? 'confirmed' : scenario === 'uncertain-removal' ? 'uncertain' : 'failed', JSON.stringify(result));
    assert.equal(existsSync(f.path), !allowed, 'only verified unused worktrees are removed');
    assert.equal(f.calls[0], allowed || scenario === 'uncertain-removal' ? 1 : 0);
    assert.equal(f.git('rev-parse', 'refs/heads/feat/FIX-1'), branchHead, 'the branch ref stays available');
    if (allowed) { assert.equal(result.outcomes[0].physicalRemoval, true); f.restart(); assert.deepEqual(await manageCleanup(f.c, f.store, f.t3, f.kanvil, input, 'fixture', f.boundary), result); assert.equal(f.calls[0], 1, 'restart never repeats deletion'); }
  } finally { f.close(); }
});

test('manual deletion recognises a squash-merged branch', async () => {
  const f = fixture(); try {
    f.owners();
    const commit = (cwd: string, message: string) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', message]);
    writeFileSync(join(f.path, 'file'), 'first\n'); commit(f.path, 'first');
    writeFileSync(join(f.path, 'file'), 'second\n'); commit(f.path, 'second');
    const blocked = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'remove', id: randomUUID(), targets: [f.target], reason: 'Unmerged yet' }, 'fixture', f.boundary);
    assert.equal(blocked.state, 'failed'); assert.match(blocked.outcomes[0].message, /not verified merged/); assert.equal(blocked.outcomes[0].code, 'unmerged');
    f.git('merge', '--squash', 'feat/FIX-1'); commit(f.repo, 'squash');
    f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'));
    const result = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'remove', id: randomUUID(), targets: [f.target], reason: 'Squash merged' }, 'fixture', f.boundary);
    assert.equal(result.state, 'confirmed', JSON.stringify(result.outcomes)); assert.equal(result.outcomes[0].physicalRemoval, true); assert.ok(!existsSync(f.path));
  } finally { f.close(); }
});

test('manual deletion closes idle T3 shells but never a terminal running a command', async () => {
  const f = fixture(); try {
    f.owners(); f.terminal(true);
    const busy = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'remove', id: randomUUID(), targets: [f.target], reason: 'Busy shell' }, 'fixture', f.boundary);
    assert.equal(busy.state, 'failed'); assert.match(busy.outcomes[0].message, /terminals/i); assert.equal(busy.outcomes[0].code, 'in-use'); assert.equal(f.closes.length, 0); assert.ok(existsSync(f.path));
    f.restart(); f.closes.length = 0; f.terminal(false);
    const idle = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'remove', id: randomUUID(), targets: [f.target], reason: 'Idle shell' }, 'fixture', f.boundary);
    assert.equal(idle.state, 'confirmed', JSON.stringify(idle.outcomes)); assert.deepEqual(f.closes, [{ threadId: 'owner', terminalId: 'setup-shell' }]); assert.ok(!existsSync(f.path));
  } finally { f.close(); }
});

test('reviewed normal removal refuses a replacement at the same clean branch and path', async () => {
  const f = fixture();
  try {
    const check = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'inspect', ...f.target }, 'fixture', f.boundary);
    assert.equal(check.state, 'eligible');
    f.git('worktree', 'move', f.path, join(f.dir, 'original'));
    f.git('worktree', 'add', '-q', '--force', f.path, 'feat/FIX-1');
    const result = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'remove', id: randomUUID(),
      targets: [{ ...f.target, fingerprint: check.fingerprint }], reason: 'Reviewed worktree' }, 'fixture', f.boundary);
    assert.equal(result.outcomes[0].state, 'failed');
    assert.match(result.outcomes[0].message, /review again/i);
    assert.ok(existsSync(f.path));
    assert.equal(f.calls[0], 0);
  } finally { f.close(); }
});
