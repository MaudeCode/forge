import test from 'node:test';
import assert from 'node:assert/strict';
import { inventory, refreshInventory, upNext, blockerTree } from '../src/scheduler.ts';
import { dispatchFixture } from './dispatch-fixture.ts';

test('queue projections retain actual labels and metadata for ready, dependency-projected and held tickets', async t => {
  const f = dispatchFixture(t);
  f.tasks[1].status = 'todo';
  f.tasks[1].priority = 'low';
  f.tasks[1].labels!.push({ name: 'blocker-only' });
  f.tasks[0].labels!.push({ name: 'root-only' });
  f.tasks[0].epicId = 'epic-1';
  f.tasks.push({ ...f.task('held', 3, 'todo'), labels: [{ name: 'sf' }, { name: 'bug' }], epicId: 'epic-2' });
  const queue = await inventory(f.c, f.kanvil, [], [], f.store);
  const result = upNext(f.c, f.store, queue);
  const root = result.tickets.find(t => t.id === 'root')!;
  const blocker = result.tickets.find(t => t.id === 'blocker')!;
  assert.deepEqual(root.labels, ['sf', 'med', 'root-only'], 'projected tickets retain their own actual tags');
  assert.deepEqual(blocker.labels, ['sf', 'med', 'blocker-only']);
  assert.equal(blocker.priority, 'high', 'effective queue priority still inherits');
  assert.deepEqual([root.epicId, blocker.epicId, result.held[0].epicId], ['epic-1', null, 'epic-2'], 'rows name their Epic so the Queue can hide Epic members');
  assert.deepEqual(result.held.map(h => [h.key, h.projectId, h.priority, h.labels, h.difficulty]), [['FIX-3', 'FIX', 'high', ['sf', 'bug'], undefined]], 'held tickets carry metadata even without a difficulty label');
});

test('run snapshots retain freshly validated ticket labels and priority across storage', async t => {
  const f = dispatchFixture(t);
  f.hooks.read = async (name, _id, final) => {
    if (final && name === 'ticket' && _id === 'root') {
      f.tasks[0].priority = 'urgent';
      f.tasks[0].labels!.push({ name: 'fresh' });
    }
  };
  assert.equal((await f.run()).reason, 'dispatched');
  const job = f.store.jobs()[0];
  assert.equal(job.priority, 'urgent', 'snapshot uses final tracker read rather than stale inventory priority');
  assert.deepEqual(job.labels, ['sf', 'med', 'fresh'], 'snapshot uses complete associated labels from final validation');
});


test('ticket projections preserve native automation readiness independently of labels', async t => {
  const f = dispatchFixture(t);
  f.tasks[0].automationReady = true;
  f.tasks[1].status = 'todo';
  f.tasks[1].automationReady = true;
  f.tasks.push({ ...f.task('held', 3, 'todo'), automationReady: true, labels: [{ name: 'sf' }] });
  const result = upNext(f.c, f.store, await inventory(f.c, f.kanvil, [], [], f.store));
  assert.equal(result.tickets.find(t => t.id === 'root')?.automationReady, true, 'projected dependency ticket retains native readiness');
  assert.equal(result.tickets.find(t => t.id === 'blocker')?.automationReady, true, 'ready queue ticket retains native readiness');
  assert.equal(result.held.find(t => t.key === 'FIX-3')?.automationReady, true, 'held tickets retain native content readiness independently of eligibility');
  const notReady = upNext(f.c, f.store, { ready: [], skipped: [{ key: 'FIX-4', code: 'not-ready', reason: 'held', ticket: { id: 'not-ready', key: 'FIX-4', projectId: 'FIX', priority: 'high', createdAt: '2026-01-01', labels: [{ name: 'sf' }], automationReady: false } }] });
  assert.equal(notReady.held[0].automationReady, false, 'sf label cannot make a native false ticket automation ready');
  const tree = await blockerTree(f.c, f.kanvil, 'root');
  assert.equal(tree.target.automationReady, true);
  assert.equal(tree.tickets[0].automationReady, true, 'dependency details retain native readiness');
});

test('a project left out of automatic work lists its tickets apart from the ones Forge starts, and its failed read keeps the last rows', async t => {
  const f = dispatchFixture(t), queue = () => JSON.parse(f.store.get('upNext')!);
  const keys = (list?: { tickets: { key: string }[]; held: { key: string }[] }) => [list?.tickets, list?.held].map(rows => rows?.map(row => row.key));
  f.c.projects.push({ ...f.c.projects[0], name: 'OFF', key: 'OFF', enabled: false, trackerProjectId: 'OFF', runtimeProjectId: 'OFF' });
  f.tasks.push({ ...f.task('off', 7, 'todo'), projectId: 'OFF' }, { ...f.task('off-unclassified', 8, 'todo'), projectId: 'OFF', labels: [] });
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  assert.deepEqual(keys(queue()), [['FIX-1'], []], 'admission reads these rows, so the project must stay out of them');
  assert.deepEqual(keys(queue().manual), [['OFF-7'], ['OFF-8']]);

  f.tasks[0].title = 'Renamed';
  const tasks = f.kanvil.tasks.bind(f.kanvil);
  t.mock.method(f.kanvil, 'tasks', async (projectId: string, statuses?: string[]) => {
    if (projectId === 'OFF') throw new Error('tracker is down');
    return tasks(projectId, statuses);
  });
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  assert.equal(queue().tickets[0].title, 'Renamed', 'the automatic queue still updates');
  assert.deepEqual(keys(queue().manual), [['OFF-7'], ['OFF-8']]);
});

test('tickets Kanvil holds are published apart from every row Forge acts on, without a read of their own', async t => {
  const f = dispatchFixture(t), queue = () => JSON.parse(f.store.get('upNext')!);
  const rows = (list: { onHold?: { key: string; reason: string; holdReason?: string }[] }) => list.onHold?.map(row => [row.key, row.reason, row.holdReason]);
  f.c.projects.push({ ...f.c.projects[0], name: 'OFF', key: 'OFF', enabled: false, trackerProjectId: 'OFF', runtimeProjectId: 'OFF' });
  const held = { ...f.task('held', 3, 'todo'), holdReason: 'Pick a difficulty first', automationReady: false, epicId: 'epic-1' };
  const readiness = { ready: false, reasons: [{ code: 'criteria', message: 'Acceptance criteria are missing' }] };
  f.tasks.push(held, { ...f.task('manual', 4, 'todo'), automationReady: false }, { ...f.task('incomplete', 5, 'todo'), readiness },
    { ...f.task('archived', 6, 'todo'), holdReason: 'Old', archived: true }, { ...f.task('later', 7, 'backlog'), holdReason: 'Not yet' },
    { ...f.task('off', 8, 'todo'), projectId: 'OFF', holdReason: 'Waits for a phone' });
  const read = await inventory(f.c, f.kanvil, [], [], f.store);
  assert.deepEqual([read.ready.map(row => row.key), read.skipped], [['FIX-1'], []], 'discovery and decisions read these, and a hold is free text');

  f.calls.length = 0;
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  assert.deepEqual(rows(queue()), [['FIX-3', 'On hold', 'Pick a difficulty first'], ['FIX-4', 'Agent work is not enabled', undefined], ['FIX-5', 'Acceptance criteria are missing', undefined]]);
  assert.deepEqual([queue().onHold[0].projectId, queue().onHold[0].labels, queue().onHold[0].epicId], ['FIX', ['sf', 'med'], 'epic-1'], 'the filters need the metadata of a held row');
  assert.deepEqual(rows(queue().manual), [['OFF-8', 'On hold', 'Waits for a phone']]);
  assert.deepEqual([queue().tickets.map((row: { key: string }) => row.key), queue().held], [['FIX-1'], []], 'admission starts from these rows');
  assert.deepEqual(f.calls.filter(call => /:(held|manual|incomplete|off):/.test(call)), [], 'listing a ticket on hold reads nothing for it');

  Object.assign(held, { holdReason: null, automationReady: true });
  const tasks = f.kanvil.tasks.bind(f.kanvil);
  t.mock.method(f.kanvil, 'tasks', async (projectId: string, statuses?: string[]) => {
    if (projectId === 'OFF') throw new Error('tracker is down');
    return tasks(projectId, statuses);
  });
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  assert.deepEqual([queue().tickets.map((row: { key: string }) => row.key), rows(queue())?.map(([key]) => key)], [['FIX-1', 'FIX-3'], ['FIX-4', 'FIX-5']], 'a cleared hold makes the ticket ready on the next read');
  assert.deepEqual(rows(queue().manual), [['OFF-8', 'On hold', 'Waits for a phone']], 'a failed read of the manual projects keeps their last rows');
});
