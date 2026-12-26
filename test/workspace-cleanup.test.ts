import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupNextWorkspace, reconcile, UNCONFIRMED_LAUNCH } from '../src/scheduler.ts';
import { fixture } from './cleanup-fixture.ts';
import { mockT3, projectRuns, v2Thread } from './v2-fixture.ts';
import { coreScenarios, testWorkspaceCleanup } from './workspace-cleanup-fixture.ts';

testWorkspaceCleanup('direct', coreScenarios);

test('threadless dismissal finishes cleanup and still stops a late launch', async () => {
  const f = fixture(); try {
    const job = { ...f.job(), state: 'dismissed' as const, reason: UNCONFIRMED_LAUNCH, thread: undefined, completedAt: null };
    f.store.save(job);
    await cleanupNextWorkspace(f.c, f.store, f.t3, f.kanvil, new Set());
    const saved = f.store.job(job.id)!;
    assert.ok(saved.workspaceCleanedAt, saved.workspaceCleanupError);
    assert.equal(JSON.parse(f.store.get('cleanupMaintenance')!).state, 'complete');
    assert.equal(await cleanupNextWorkspace(f.c, f.store, f.t3, f.kanvil, new Set()), false);
    const stopped: string[] = [];
    const late = v2Thread({ id: job.threadId, status: 'running', activeRunId: 'late-run' });
    await reconcile(f.c, f.store, mockT3({ stop: async (id: string) => { stopped.push(id); } }), f.kanvil, projectRuns([late]));
    assert.deepEqual(stopped, [job.threadId]);
  } finally { f.close(); }
});
