import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { manageCleanup } from '../src/cleanup.ts';
import { fixture } from './cleanup-fixture.ts';

test('inspection joins alias and thread owners without loading unrelated history', async t => {
  const f = fixture();
  try {
    f.owners();
    const alias = join(f.dir, 'alias');
    fs.symlinkSync(f.path, alias);
    const job = { ...f.job(), thread: undefined };
    f.store.save(job);
    f.store.save({ ...job, id: 'alias', threadId: 'other', dismissedWorktreePath: alias, state: 'running' });
    f.store.save({ ...job, id: 'unrelated', threadId: 'gone', workspaceCleanedAt: job.completedAt! });
    const reads = t.mock.method(f.store, 'jobSummaries');
    const detail = await manageCleanup(f.c, f.store, f.t3, f.kanvil, { type: 'inspect', ...f.target }, 'fixture', f.boundary);
    assert.deepEqual(detail.jobs.map((j: { id: string }) => j.id), ['job', 'alias']);
    assert.equal(detail.forceAllowed, false);
    assert.equal(reads.mock.calls.filter(call => !call.arguments.length).length, 0, 'unfiltered job reads');
  } finally { f.close(); }
});

test('inspection resolves repeated working directories once but counts each process', async t => {
  const f = fixture(), child = join(f.path, 'child');
  try {
    fs.mkdirSync(child);
    f.boundary.processes = async () => [child, child, child];
    const read = t.mock.method(fs, 'realpathSync');
    syncBuiltinESMExports();
    const detail = await f.inspect();
    assert.equal(detail.processCount, 3);
    assert.equal(read.mock.calls.filter(call => call.arguments[0] === child).length, 1);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); f.close(); }
});
