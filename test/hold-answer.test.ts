import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CycleOptions } from '../src/scheduler.ts';
import { serveControl, type ControlCommand, type ControlResult } from '../src/control.ts';
import { cycle, refreshInventory } from '../src/scheduler.ts';
import { serviceFixture } from './dispatch-fixture.ts';

const HOLD = 'Choose which export format ships first.', ANSWER = 'Ship CSV first.';
const reasons = { hold: { code: 'hold', message: HOLD }, off: { code: 'not_enabled', message: 'Agent work has not been enabled' } };
const request = (n = 1) => `11111111-1111-4111-8111-11111111111${n}`;

// A held ticket behind a tracker that applies each request ID once and refuses a stale version.
function held(t: TestContext) {
  const f = serviceFixture(t), row = f.tasks[0] as Record<string, any>;
  Object.assign(row, { version: 3, holdReason: HOLD, automationReady: false, readiness: { ready: false, reasons: [reasons.hold, reasons.off] } });
  const comments = new Map<string, string>(), updates = new Map<string, Record<string, unknown>>();
  // `before` and `after` run around each write, so a test can fail it with or without its effect.
  const write = { before: async (_step: 'comment' | 'update') => {}, after: async (_step: 'comment' | 'update') => {} };
  t.mock.method(f.kanvil, 'addComment', async (_project: string, _id: string, body: string, requestId: string) => {
    await write.before('comment');
    if (!comments.has(requestId)) { comments.set(requestId, body); row.version++; }
    await write.after('comment');
  });
  t.mock.method(f.kanvil, 'updateTicket', async (_project: string, _id: string, version: number, changes: Record<string, unknown>, requestId: string) => {
    await write.before('update');
    if (!updates.has(requestId)) {
      if (version !== row.version) throw new Error('Ticket changed; read it again');
      updates.set(requestId, changes); Object.assign(row, changes, { version: version + 1, readiness: { ready: true, reasons: [] } });
    }
    await write.after('update');
  });
  const answer = (extra: Partial<CycleOptions> = {}, id = request()): Promise<ControlResult & { data: any }> => f.internal.handle({ type: 'dispatch', options: { manual: true, requestId: id, model: 'sol', ticket: 'FIX-1', overrideLimits: true, answer: { text: ANSWER, holdReason: HOLD, automationReady: false }, ...extra } });
  const prompts = () => JSON.stringify(f.launches);
  const finish = () => { for (const job of f.store.jobs()) f.store.save({ ...job, state: 'complete', completedAt: new Date().toISOString() }); };
  return { ...f, row, comments, updates, write, answer, prompts, finish };
}

test('an answered hold becomes one comment and one update, and the run is told what the answer covers', async t => {
  const f = held(t), before = structuredClone(f.row);
  const result = await f.answer();
  assert.deepEqual([...f.updates.values()], [{ automationReady: true, holdReason: null }]);
  assert.equal(result.data.reason, 'dispatched');
  assert.equal(f.comments.size, 1);
  for (const text of [HOLD, ANSWER]) { assert.match([...f.comments.values()][0]!, new RegExp(text)); assert.match(f.prompts(), new RegExp(text)); }
  assert.match(f.prompts(), /authorizes only what it says.+does not settle the hold.+awaiting-human/);
  assert.deepEqual(f.row, { ...before, version: 5, automationReady: true, holdReason: null, readiness: { ready: true, reasons: [] } });
});

for (const [name, change, refusal] of [
  ['an unfinished blocker', f => { f.tasks[1].status = 'todo'; }, /unfinished blocker/],
  ['a missing difficulty', f => { f.row.labels = [{ name: 'sf' }]; }, /needs a native difficulty/],
  ['missing acceptance criteria', f => { f.row.readiness.reasons.push({ code: 'acceptance_criteria', message: 'Acceptance criteria are missing' }); }, /Acceptance criteria are missing/],
  ['another status', f => { f.row.status = 'in_progress'; }, /Ticket is in_progress/],
  ['an open run', f => { f.store.save({ id: 'open', kind: 'ticket', projectId: 'FIX', taskId: 'root', ticketKey: 'FIX-1', threadId: 'open', messageId: 'm', createdAt: new Date().toISOString(), state: 'waiting', reason: 'Fixture', lastPersonalActivity: null, reportPath: join(f.dir, 'report'), prUrls: [], completedAt: null }); }, /already has a waiting Forge run/],
  ['earlier work', f => { execFileSync('/usr/bin/git', ['-C', join(f.dir, 'repo'), '-c', 'user.name=x', '-c', 'user.email=x@example.test', 'commit', '-qm', 'x', '--allow-empty']); execFileSync('/usr/bin/git', ['-C', join(f.dir, 'repo'), 'branch', 'fix/FIX-1-earlier']); }, /Existing Git branch references this ticket/],
  ['a hold that changed after the dialog opened', f => { f.row.holdReason = 'A newer question.'; }, /the hold on FIX-1 changed after you opened it.+A newer question\./],
  ['a hold cleared after the dialog opened', f => { Object.assign(f.row, { holdReason: null, automationReady: true }); }, /FIX-1 is not on hold/],
] as [string, (f: ReturnType<typeof held>) => void, RegExp][]) test(`an answer changes nothing in the tracker with ${name}`, async t => {
  const f = held(t); change(f);
  const result = await f.answer();
  assert.equal(result.code, 1);
  assert.match(result.data.skipped?.[0]?.reason ?? result.data.message, refusal);
  assert.deepEqual([f.comments.size, f.updates.size, f.launches.length], [0, 0, 0]);
});

test('a hold reason needs an answer; a ticket whose agent work is only not enabled does not', async t => {
  const f = held(t), blank = { text: ' ', automationReady: false };
  assert.equal((await f.answer({ answer: { ...blank, holdReason: HOLD } })).data.reason, 'answer-required');
  assert.equal(f.comments.size, 0);
  Object.assign(f.row, { holdReason: null, readiness: { ready: false, reasons: [reasons.off] } });
  assert.equal((await f.answer({ answer: { ...blank, holdReason: null } }, request(2))).data.reason, 'dispatched');
  assert.deepEqual([...f.updates.values()], [{ automationReady: true, holdReason: null }]);
});

for (const step of ['comment', 'update'] as const) test(`a failed ${step} starts nothing, names itself, and a retry with the same answer adds no second comment`, async t => {
  const f = held(t);
  // The comment fails after it was stored, as a lost response does; the update fails without effect.
  f.write[step === 'comment' ? 'after' : 'before'] = async at => { if (at === step) throw new Error('Tracker offline'); };
  const failed = await f.answer();
  assert.equal(failed.code, 1);
  assert.match(failed.data.message, step === 'comment' ? /Adding your answer as a comment failed/ : /Clearing the hold failed/);
  assert.match(failed.data.answerProgress, step === 'comment' ? /did not change the hold/ : /Your answer is a comment on the ticket/);
  assert.deepEqual([f.row.holdReason, f.launches.length], [HOLD, 0]);
  f.write.before = f.write.after = async () => {};
  assert.equal((await f.answer({}, request(2))).data.reason, 'dispatched');
  assert.deepEqual([f.comments.size, f.updates.size, f.launches.length], [1, 1, 1]);
});

// Each stop leaves exactly what a process killed there leaves: the operation and answer records it had written, and the tracker's state.
for (const stop of ['before the comment', 'after the comment', 'before the update', 'after the update', 'before the start'] as const) test(`a request interrupted ${stop} continues to one comment, one update and one run`, async t => {
  const f = held(t), file = join(f.c.stateDir, 'web-requests', `${request()}.json`);
  let saved: { operation: string; answer: string } | undefined;
  const interrupt = () => { saved = { operation: readFileSync(file, 'utf8'), answer: f.store.get('holdAnswer:root')! }; throw new Error('Interrupted'); };
  const [when, , step] = stop.split(' ');
  if (step === 'start') f.hooks.quota = async () => interrupt();
  else f.write[when as 'before' | 'after'] = async at => { if (at === step) interrupt(); };
  const task = f.kanvil.task.bind(f.kanvil), reading = t.mock.method(f.kanvil, 'task', async (id: string, project?: string) => { if (saved) throw new Error('Interrupted'); return task(id, project); });
  assert.equal((await f.answer()).code, 1);
  assert.equal(f.launches.length, 0);
  f.hooks.quota = async () => {}; f.write.before = f.write.after = async () => {}; reading.mock.restore();
  writeFileSync(file, saved!.operation); f.store.set('holdAnswer:root', saved!.answer);
  assert.equal(JSON.parse(saved!.operation).state, 'running');
  assert.equal((await f.answer()).data.reason, 'dispatched');
  assert.equal((await f.answer()).data.reason, 'dispatched', 'the finished request only repeats its result');
  assert.deepEqual([f.comments.size, f.updates.size, f.launches.length], [1, 1, 1]);
});

test('an interrupted request does not clear a hold placed after its own update', async t => {
  const f = held(t), file = join(f.c.stateDir, 'web-requests', `${request()}.json`);
  let operation = '', answer = '';
  f.write.before = async at => { if (at === 'update') { operation = readFileSync(file, 'utf8'); answer = f.store.get('holdAnswer:root')!; } };
  f.hooks.quota = async () => { throw new Error('Interrupted'); };
  await f.answer();
  writeFileSync(file, operation); f.store.set('holdAnswer:root', answer);
  Object.assign(f.row, { holdReason: HOLD, version: f.row.version + 1, readiness: { ready: false, reasons: [reasons.hold] } });
  const result = await f.answer();
  assert.match(result.data.message, /put on hold again/);
  assert.deepEqual([f.row.holdReason, f.updates.size, f.launches.length], [HOLD, 1, 0]);
});

test('an answer whose start was refused reaches the next run only, whoever starts it', async t => {
  const f = held(t);
  f.hooks.quota = async () => { throw new Error('Quota unreadable'); };
  const refused = await f.answer();
  assert.match(refused.data.answerProgress, /hold is cleared, and your answer waits/);
  assert.equal(f.row.holdReason, null);
  f.hooks.quota = async () => {};
  await f.run(); assert.match(f.prompts(), new RegExp(ANSWER));
  f.finish(); f.launches.length = 0;
  await f.run(); assert.equal(f.launches.length, 1); assert.doesNotMatch(f.prompts(), new RegExp(ANSWER));
});

test('an answer waiting for a run is dropped when the ticket is put on hold again', async t => {
  const f = held(t);
  f.hooks.quota = async () => { throw new Error('Quota unreadable'); };
  await f.answer(); f.hooks.quota = async () => {};
  Object.assign(f.row, { holdReason: 'Another question.', version: f.row.version + 1 });
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  Object.assign(f.row, { holdReason: null, version: f.row.version + 1 });
  await f.run(); assert.equal(f.launches.length, 1); assert.doesNotMatch(f.prompts(), new RegExp(ANSWER));
});

test('a limit queues the answered ticket, and its queued run receives the answer', async t => {
  const f = held(t);
  f.c.concurrency.codex = 0; writeFileSync(process.env.FORGE_CONFIG!, JSON.stringify(f.c));
  assert.equal((await f.answer({ overrideLimits: [] })).data.reason, 'plan-started');
  assert.equal(f.launches.length, 0);
  f.c.concurrency.codex = 1; writeFileSync(process.env.FORGE_CONFIG!, JSON.stringify(f.c));
  await cycle(f.c, f.store, {}, { runtime: f.t3, tracker: f.kanvil, workKind: 'chains' });
  assert.equal(f.launches.length, 1); assert.match(f.prompts(), new RegExp(ANSWER));
});

test('an automatic start between the update and the named start counts as the answered start', async t => {
  const f = held(t);
  f.write.after = async step => { if (step === 'update') await cycle(f.c, f.store, {}, { runtime: f.t3, tracker: f.kanvil }); };
  const result = await f.answer();
  assert.deepEqual([result.code, result.data.reason, f.launches.length], [0, 'dispatched', 1]);
  assert.equal(result.data.jobId, f.store.jobs()[0]!.id);
  assert.match(f.prompts(), new RegExp(ANSWER));
  f.finish(); f.launches.length = 0;
  await f.run(); assert.doesNotMatch(f.prompts(), new RegExp(ANSWER), 'the answer was used');
});

for (const [name, extra] of [['a chain', { chain: 'all' }], ['an Epic', { ticket: undefined, epic: 'epic' }], ['an unnamed start', { ticket: undefined }], ['an agent request', { agent: true }]] as const) test(`${name} cannot answer a hold`, async t => {
  const f = held(t), result = await f.answer(extra);
  assert.match(result.data.message, /Only the owner's start of one named ticket/);
  assert.deepEqual([f.comments.size, f.updates.size, f.launches.length], [0, 0, 0]);
});

test('forge dispatch sends an answer file with the directory it was typed in', async t => {
  const f = held(t), seen: ControlCommand[] = [], file = join(f.dir, 'answer.md'), main = new URL('../src/main.ts', import.meta.url).pathname;
  writeFileSync(file, `${ANSWER}\n`);
  const server = serveControl(f.c.stateDir, async command => { seen.push(command); return { code: 0, data: { reason: 'dispatched' } }; });
  t.after(() => server.close()); await new Promise(resolve => server.once('listening', resolve));
  await promisify(execFile)(process.execPath, [main, 'dispatch', '--ticket', 'FIX-1', '--answer-file', file], { env: { ...process.env, FORGE_CONFIG: process.env.FORGE_CONFIG }, cwd: process.cwd() });
  assert.deepEqual(seen, [{ type: 'dispatch', options: { manual: true, ticket: 'FIX-1', answer: { text: ANSWER } }, callerCwd: process.cwd() }]);
});
