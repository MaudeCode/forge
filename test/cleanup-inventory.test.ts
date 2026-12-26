import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { cleanupPresentation, manageCleanup, cleanupInventory, readCleanupCatalog, refreshCleanupCatalog } from '../src/cleanup.ts';
import { Store } from '../src/store.ts';
import { fixture } from './cleanup-fixture.ts';
import { CLEANUP_CODES, type CleanupReasonCode } from '../web/lib/format.js';

test('read-only inventory includes orphan, shared, missing and cleaned records; repository failures stay separate', async () => {
  const f = fixture(); try {
    f.owners(2); const j = f.job(); f.store.save(j);
    const missing = { ...j, id: 'old', threadId: 'old', thread: undefined, workspaceCleanup: { path: join(f.dir, 'absent'), branch: 'old', head: f.git('rev-parse', 'HEAD') }, workspaceCleanedAt: '2026-01-03T00:00:00Z' }; f.store.save(missing);
    f.c.projects.push({ ...f.c.projects[0], trackerProjectId: 'broken', runtimeProjectId: 'broken', repoPath: join(f.dir, 'not-repository') });
    const result = await cleanupInventory(f.c, f.store, f.t3, 0, 100);
    assert.equal(result.items.find(i => i.path === f.path)!.ownership, 'shared');
    assert.equal(result.items.find(i => i.path.endsWith('/absent'))!.state, 'complete');
    assert.equal(result.errors.length, 1); assert.equal(result.items.length, 3); assert.deepEqual(f.calls, [0, 0]);
    assert.equal((await f.inspect()).ownership, 'shared'); assert.deepEqual(f.calls, [0, 0]);
    assert.ok(existsSync(f.path));
  } finally { f.close(); }
});

test('inventory filters and sorting run before pagination and keep unknown size distinct', async () => {
  const f = fixture(); try {
    const all = await cleanupInventory(f.c, f.store, f.t3, 0, 1, undefined, { ownership: 'orphan', query: 'tree', sort: 'path' });
    assert.equal(all.total, 1); assert.equal(all.items[0].path, f.path); assert.deepEqual(all.items[0].size, { state: 'unknown', bytes: null });
    await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'inspect', ...f.target, size: true }, 'fixture', f.boundary);
    const sized = await cleanupInventory(f.c, f.store, f.t3, 0, 50, undefined, { sort: 'size' });
    assert.equal(sized.items[0].path, f.path); assert.equal(sized.items[0].size.state, 'known'); assert.ok(sized.items[0].size.bytes !== null && sized.items[0].size.bytes > 0);
  } finally { f.close(); }
});

for (const uncertain of [false, true]) test(`action-only cleanup remains in inventory after restart: ${uncertain ? 'uncertain' : 'confirmed'}`, async () => {
  const f = fixture(); try {
    const review = await f.review(); if (uncertain) f.lostAfter();
    const action = await f.force(review); assert.equal(action.state, uncertain ? 'uncertain' : 'confirmed');
    f.restart();
    const inventory = await cleanupInventory(f.c, f.store, f.t3), row = inventory.items.find(i => i.path === f.path);
    assert.ok(row, 'an action-only workspace remains visible after its directory and Git registration are absent');
    assert.equal(row.present, false); assert.equal(row.registered, false);
    assert.equal(row.state, uncertain ? 'blocked' : 'complete');
    assert.equal(row.lastAttempt, action.updatedAt);
    const sorted = await cleanupInventory(f.c, f.store, f.t3, 0, 50, undefined, { sort: 'attempt' });
    assert.equal(sorted.items[0].path, f.path);
    assert.equal(inventory.counts.complete, uncertain ? 0 : 1);
    assert.equal(inventory.present, 1, 'only the primary checkout remains physically present');
  } finally { f.close(); }
});

for (const scenario of ['filesystem-work', 'history-scale', 'cancellation'] as const) test(`large cleanup inventory: ${scenario}`, async t => {
  const f = fixture(), count = scenario === 'history-scale' ? 806 : 128; let immediate: NodeJS.Immediate | undefined;
  try {
    f.inventoryRecords(count);
    const original = fs.realpathSync, cancel = new AbortController(); let reads = 0, scheduled = false;
    t.mock.method(fs, 'realpathSync', (...args: any[]) => {
      reads++;
      if (scenario === 'cancellation' && args[0] === f.dir && !scheduled) { scheduled = true; immediate = setImmediate(() => cancel.abort()); }
      return (original as any)(...args);
    });
    syncBuiltinESMExports();
    if (scenario === 'cancellation') {
      await assert.rejects(cleanupInventory(f.c, f.store, f.t3, 0, 100, cancel.signal), /abort/i, 'an inventory read must yield so cancellation is handled before the scan completes');
      assert.ok(scheduled);
    } else {
      const inventory = await cleanupInventory(f.c, f.store, f.t3, 0, 100);
      assert.equal(inventory.total, count + 2, 'every historical path and both Git worktrees remain in the inventory');
      assert.equal(inventory.counts.missing, count);
      for (const item of inventory.items.filter(i => i.path.includes('/inventory-'))) { assert.equal(item.jobs.length, 1); assert.equal(item.bindings.length, 1); }
      t.diagnostic(`${count} jobs/bindings: ${reads} filesystem path resolutions`);
      assert.ok(reads <= 20 * (count * 2 + 2), `path normalization must stay linear in jobs and bindings; observed ${reads} filesystem reads for ${count} of each`);
    }
    assert.deepEqual(f.calls, [0, 0]);
  } finally { if (immediate) clearImmediate(immediate); t.mock.restoreAll(); syncBuiltinESMExports(); f.close(); }
});


test('workflow views separate retained directories from protected and historical records before pagination', async () => {
  const f = fixture(); try {
    f.inventoryRecords(3);
    const old = f.store.jobs()[0]; old.workspaceCleanedAt = '2026-01-03T00:00:00Z'; f.store.save(old);
    const result = await cleanupInventory(f.c, f.store, f.t3, 0, 1, undefined, { view: 'retained' });
    assert.equal(result.total, 1, 'retained view excludes primary, missing and already-removed records');
    assert.equal(result.items[0].path, f.path);
    assert.deepEqual(result.views, { retained: 1, protected: 1, missing: 2, removed: 1 });
    for (const [view, total] of [['protected', 1], ['missing', 2], ['removed', 1]] as const) {
      const page = await cleanupInventory(f.c, f.store, f.t3, 0, 1, undefined, { view });
      assert.equal(page.total, total); assert.equal(page.items.length, 1);
    }
    assert.deepEqual(f.calls, [0, 0]);
  } finally { f.close(); }
});


test('disk inventory identifies shared filesystems instead of presenting free space as separate per-repository capacity', async () => {
  const f = fixture(), other = fixture(); try {
    f.c.projects.push({ ...other.c.projects[0], trackerProjectId: 'other', runtimeProjectId: 'other' });
    const result = await cleanupInventory(f.c, f.store, f.t3);
    const filesystems = result.filesystems;
    assert.equal(filesystems.length, 1, 'two repositories on the same filesystem have one disk-space observation');
    assert.deepEqual(filesystems[0].repositories.sort(), [f.repo, other.repo].sort());
    assert.ok(filesystems[0].freeBytes != null && filesystems[0].freeBytes > 0);
    assert.deepEqual(f.calls, [0, 0]);
  } finally { f.close(); other.close(); }
});


test('inventory gives each retained row a human reason and one next action before inspection', async () => {
  const f = fixture(); try {
    f.owners(); const job = f.job(); f.store.save(job);
    let row = (await cleanupInventory(f.c, f.store, f.t3)).items.find(i => i.path === f.path)!;
    assert.equal((row as any).next?.group, 'ready', 'finished work with no recorded blocker offers normal removal');
    assert.equal((row as any).next.action, 'remove');
    job.workspaceCleanupError = 'Ticket is no longer Done'; f.store.save(job);
    row = (await cleanupInventory(f.c, f.store, f.t3)).items.find(i => i.path === f.path)!;
    assert.equal((row as any).next.group, 'ready'); assert.equal((row as any).next.action, 'remove');
    assert.match((row as any).next.reason, /merge.*local changes.*checked/i, 'manual deletion verifies current Git evidence instead of trusting historical ticket state');
    assert.deepEqual(f.calls, [0, 0]);
  } finally { f.close(); }
});


test('inventory distinguishes a repaired terminal permission from an undated historical cleanup error', async () => {
  const f = fixture(); try {
    f.owners(); const job = f.job(); job.workspaceCleanupError = 'EnvironmentAuthorizationError: The authenticated token is missing required scope: terminal:read.'; f.store.save(job);
    const inventory = await cleanupInventory(f.c, f.store, f.t3), row = inventory.items.find(i => i.path === f.path)!;
    assert.equal(row.next?.group, 'ready', 'a fresh successful terminal snapshot resolves the recorded permission blocker');
    assert.match(row.next!.reason, /terminal.*(?:restored|available|resolved)/i);
    assert.equal(f.store.job(job.id)!.workspaceCleanupError, job.workspaceCleanupError, 'the previous result remains history, not rewritten success');
    assert.equal(row.lastAttempt, null, 'an unknown historical timestamp must not be invented');
    f.t3.terminals = async () => { throw { _tag: 'EnvironmentAuthorizationError', detail: 'Missing terminal:read scope' }; };
    const blocked = await cleanupInventory(f.c, f.store, f.t3);
    assert.equal(blocked.terminalAccess?.state, 'unavailable');
    assert.equal(blocked.items.find(i => i.path === f.path)!.next?.group, 'attention', 'an unresolved live permission failure is still a hold');
    assert.deepEqual(f.calls, [0, 0]);
  } finally { f.close(); }
});


test('failed normal removals name their blocker and the action that clears it', async () => {
  const f = fixture(); try {
    f.owners(); const job = f.job(); f.store.save(job);
    const record = (message: string) => f.store.saveCleanupAction({ id: randomUUID(), input: { type: 'remove' }, operator: 'fixture', requestedAt: '2026-01-03T00:00:00Z', updatedAt: new Date().toISOString(), state: 'failed', targets: [f.target], reason: 'Remove finished work', outcomes: [{ path: f.path, state: 'failed', message }] });
    const row = async () => (await cleanupInventory(f.c, f.store, f.t3)).items.find(i => i.path === f.path)!.next!;
    record('Workspace HEAD is not verified merged into the remote release branch');
    assert.deepEqual(await row(), { group: 'attention', reason: 'Not merged into the release branch', action: 'force' }, 'a real refusal is not advertised as Unused');
    record('1 tracked changes, 2 untracked files will be lost');
    assert.deepEqual(await row(), { group: 'attention', reason: 'Local changes would be lost', action: 'force' });
    record('Open T3 terminals retain this workspace; A running process is using the worktree');
    assert.equal((await row()).group, 'protected', 'a folder something is using is In use, not a deletion candidate');
    record('Preserve dirty or ignored workspace contents');
    assert.equal((await row()).action, 'remove', 'a refusal under a rule that no longer applies is retried by the next delete');
    assert.ok(existsSync(f.path)); assert.deepEqual(f.calls, [0, 0]);
  } finally { f.close(); }
});


test('a cleanup reason reads the same by its code, whatever its text says, as a result saved with only the old text', () => {
  const saved: Record<CleanupReasonCode, string> = {
    'ignored-files': 'Preserve dirty or ignored workspace contents',
    'scan-limit': 'RangeError: [ERR_CHILD_PROCESS_STDIO_MAXBUFFER]: stdout maxBuffer length exceeded',
    'one-owner-required': 'Normal maintenance requires one Factory-owned job; use a force review for uncertain historical ownership',
    resumed: 'Completed thread has resumed since completion',
    'local-changes': 'Preserve workspace changes: 1 tracked, 0 untracked',
    unmerged: 'Workspace head is not part of the release branch',
    'in-use': 'Workspace still has active or pending work',
    'command-stopping': 'Command stop requested; awaiting T3 confirmation',
    'terminal-access': 'EnvironmentAuthorizationError: The authenticated token is missing required scope: terminal:read.',
    'check-incomplete': 'Ticket is no longer Done',
    'access-unverified': 'T3 terminal snapshot unavailable',
    'check-failed': 'Workspace is shared with another thread',
  };
  const at = '2026-01-01T00:00:00Z';
  const row = (error: string, errorCode?: CleanupReasonCode) => cleanupPresentation({ state: 'blocked', present: true, ownership: 'factory', bindings: [], checkedAt: at, jobs: [{ threadId: 'thread', error, errorCode }] as any });
  const removal = (message: string, code?: CleanupReasonCode) => cleanupPresentation({ state: 'review', present: true, ownership: 'orphan', bindings: [], checkedAt: at, jobs: [], lastOutcome: { path: '/work', state: 'failed', message, code, actionId: 'a', updatedAt: at } });
  for (const [code, text] of Object.entries(saved) as [CleanupReasonCode, string][]) {
    assert.deepEqual(row('Any other wording', code), row(text), `${code} on a finished run`);
    const reworded = removal('Any other wording', code), old = removal(text);
    assert.deepEqual([reworded.group, reworded.action, reworded.reason.replace('Any other wording', text)], [old.group, old.action, old.reason], `${code} on a refused removal`);
  }
  assert.deepEqual(Object.keys(saved).sort(), Object.keys(CLEANUP_CODES).sort());
  assert.deepEqual(['resumed', 'local-changes', 'unmerged', 'in-use', 'check-failed'].map(code => { const next = removal('Any other wording', code as CleanupReasonCode); return [next.group, next.action]; }),
    [['attention', 'force'], ['attention', 'force'], ['attention', 'force'], ['protected', 'inspect'], ['attention', 'inspect']]);
});

test('public inspection offers normal deletion of a clean merged orphan without a Factory report', async () => {
  const f = fixture(); try {
    const detail = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'inspect', ...f.target }, 'fixture', f.boundary);
    assert.equal(detail.state, 'eligible', JSON.stringify(detail.checks));
    assert.equal(detail.jobs.length, 0);
    assert.ok(detail.checks.some((check: any) => check.name === 'Merged HEAD' && check.state === 'pass'));
    assert.deepEqual(f.calls, [0, 0]);
    assert.equal((await cleanupInventory(f.c, f.store, f.t3)).items.find(i => i.path === f.path)!.next!.action, 'remove');
  } finally { f.close(); }
});


test('maintained cleanup inventory survives restart and serves filters without filesystem or network discovery', async t => {
  const f = fixture(); try {
    f.owners(); const job = f.job(); job.state = 'running'; f.store.save(job);
    await refreshCleanupCatalog(f.c, f.store, f.t3);
    const observed = readCleanupCatalog(f.c, f.store).checkedAt;
    job.state = 'complete'; f.store.save(job); f.restart();
    const writer = new Store(join(f.dir, 'state'));
    const jobs = t.mock.method(f.store, 'jobSummaries'), actions = t.mock.method(f.store, 'cleanupActions');
    t.mock.method(f.t3, 'snapshot', async () => { assert.fail('cached page reads cannot call the runtime'); });
    t.mock.method(f.store, 'jobs', () => { assert.fail('cached page reads cannot deserialize historical dispatch commands'); });
    t.mock.method(fs, 'realpathSync', () => { assert.fail('cached page reads cannot resolve filesystem paths'); }); syncBuiltinESMExports();
    try {
      const page = readCleanupCatalog(f.c, f.store, 0, 1, { view: 'retained', query: 'FIX-1', sort: 'path' });
      assert.equal(page.checkedAt, observed, 'a cache read does not invent a new discovery timestamp');
      assert.equal(page.total, 1); assert.equal(page.items.length, 1); assert.equal(page.items[0].path, f.path);
      assert.equal(page.items[0].jobs[0].state, 'complete', 'finished run state is projected immediately from the ledger');
      assert.notEqual(page.items[0].next!.group, 'protected');
      const again = readCleanupCatalog(f.c, f.store).items.find(item => item.path === f.path)!;
      assert.equal(again, page.items[0], 'pages share the cached row');
      assert.ok(Object.isFrozen(again) && Object.isFrozen(again.jobs[0].prUrls));
      assert.deepEqual([jobs.mock.callCount(), actions.mock.callCount()], [0, 1], 'paging reuses the projection without reading all jobs');
      writer.save({ ...job, state: 'running' });
      const resumed = readCleanupCatalog(f.c, f.store).items.find(item => item.path === f.path)!;
      assert.equal(resumed.next!.group, 'protected', 'a different connection changed ownership');
      assert.deepEqual(f.calls, [0, 0]);
    } finally { writer.close(); t.mock.restoreAll(); syncBuiltinESMExports(); }
  } finally { f.close(); }
});

test('verified removal outcomes update maintained inventory before another discovery scan', async () => {
  const f = fixture(); try {
    await refreshCleanupCatalog(f.c, f.store, f.t3);
    const at = new Date().toISOString();
    f.store.saveCleanupAction({ id: randomUUID(), input: {}, operator: 'fixture', requestedAt: at, updatedAt: at, state: 'confirmed', targets: [f.target], reason: 'Verified fixture outcome', outcomes: [{ path: f.path, state: 'confirmed', physicalRemoval: true, message: 'removed' }] });
    const retained = readCleanupCatalog(f.c, f.store, 0, 50, { view: 'retained' });
    assert.equal(retained.total, 0, 'a known confirmed removal leaves the retained list immediately');
    const gone = readCleanupCatalog(f.c, f.store, 0, 50, { view: 'gone' });
    assert.equal(gone.items.find(item => item.path === f.path)!.present, false);
    assert.equal(gone.staleResults, false, 'known durable outcomes do not force the client to wait for a rescan');
  } finally { f.close(); }
});

test('a failed background discovery preserves the previous catalog and configuration changes invalidate it', async () => {
  const f = fixture(); try {
    await refreshCleanupCatalog(f.c, f.store, f.t3);
    const previous = readCleanupCatalog(f.c, f.store);
    f.unknown(); await refreshCleanupCatalog(f.c, f.store, f.t3);
    const degraded = readCleanupCatalog(f.c, f.store);
    assert.equal(degraded.checkedAt, previous.checkedAt);
    assert.ok(degraded.items.some(item => item.path === f.path)); assert.ok(degraded.errors.length);
    const changed = { ...f.c, projects: [{ ...f.c.projects[0], repoPath: join(f.dir, 'different') }] };
    const invalid = readCleanupCatalog(changed, f.store);
    assert.equal(invalid.checkedAt, ''); assert.equal(invalid.items.length, 0); assert.equal(invalid.refreshing, true);
  } finally { f.close(); }
});


test('offline inventory discovery materializes the same persistent catalog used by page reads', async () => {
  const f = fixture(); try {
    const discovered = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'inventory', view: 'retained' }, 'offline fixture', f.boundary);
    assert.ok(discovered.items.some((item: any) => item.path === f.path)); assert.ok(f.store.get('cleanupCatalog'));
    f.restart(); const cached = readCleanupCatalog(f.c, f.store, 0, 50, { view: 'retained' });
    assert.equal(cached.checkedAt, discovered.checkedAt); assert.equal(cached.total, discovered.total); assert.deepEqual(f.calls, [0, 0]);
  } finally { f.close(); }
});

test('catalog discovery is triggered by lifecycle and removal changes rather than heartbeat bookkeeping', () => {
  const f = fixture(); try {
    let changes = 0; f.store.onCleanupChange = () => { changes++; };
    const job = f.job(); f.store.save(job); assert.equal(changes, 1);
    job.workspaceCleanupAttemptedAt = new Date().toISOString(); job.workspaceCleanupError = 'Still held'; f.store.save(job);
    job.thread!.updatedAt = new Date().toISOString(); f.store.save(job);
    assert.equal(changes, 1, 'retry timestamps and thread heartbeats do not rescan every repository');
    job.state = 'waiting'; f.store.save(job); assert.equal(changes, 2);
    job.state = 'complete'; f.store.save(job); assert.equal(changes, 3);
    job.workspaceCleanedAt = new Date().toISOString(); f.store.save(job); assert.equal(changes, 4);
    const at = new Date().toISOString(), action = { id: randomUUID(), input: {}, operator: 'fixture', requestedAt: at, updatedAt: at, state: 'requested' as const, targets: [f.target], reason: 'Fixture', outcomes: [] as any[] };
    f.store.saveCleanupAction(action); assert.equal(changes, 5);
    action.outcomes.push({ path: f.path, state: 'failed', message: 'Preserved' }); f.store.saveCleanupAction(action);
    assert.equal(changes, 5, 'failed attempts update the ledger without another discovery');
    action.outcomes = [{ path: f.path, state: 'confirmed', physicalRemoval: true, message: 'removed' }]; f.store.saveCleanupAction(action);
    assert.equal(changes, 6, 'verified physical changes request discovery');
  } finally { f.close(); }
});
