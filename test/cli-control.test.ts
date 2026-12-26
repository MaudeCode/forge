import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { serveControl, type ControlCommand } from '../src/control.ts';
import { runFactory } from '../src/web.ts';
import { dispatchFixture } from './dispatch-fixture.ts';

// Real CLI processes: main.ts reads its arguments, finds the scheduler's socket and prints the outcome.
const cli = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>(resolve => {
  execFile(process.execPath, [new URL('../src/main.ts', import.meta.url).pathname, ...args], { env: { ...process.env, NODE_NO_WARNINGS: '1' } },
    (error, out, err) => resolve({ code: error ? Number(error.code) : 0, out: out.trim(), err: err.trim() }));
});
async function scheduler(t: test.TestContext, stateDir: string) {
  const seen: ControlCommand[] = [];
  const server = serveControl(stateDir, async command => { seen.push(command); return { code: 3, data: { took: command.type } }; });
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  return seen;
}

test('each control command reaches the running scheduler and prints its reply and code', async t => {
  const f = dispatchFixture(t), seen = await scheduler(t, f.c.stateDir);
  const commands: [string[], ControlCommand][] = [
    [['job-stop', 'j1'], { type: 'job-stop', jobId: 'j1' }],
    [['phase', 'j1', 'key', 'merge'], { type: 'job-phase', jobId: 'j1', phaseKey: 'key', phase: 'merge' }],
    [['job-dismiss', 'j1', '--reset-ticket'], { type: 'job-dismiss', jobId: 'j1', resetTicket: true }],
    [['plan-cancel', 'p1'], { type: 'plan-cancel', planId: 'p1' }],
    [['plan-dismiss', 'p1', 't1'], { type: 'plan-dismiss', planId: 'p1', taskId: 't1' }],
    [['plan-order', 'p2', 'p1'], { type: 'plan-order', planIds: ['p2', 'p1'] }],
    [['plan-override', 'p1', '--override', 'idle'], { type: 'plan-override', callerCwd: process.cwd(), planId: 'p1', overrideLimits: ['idle'] }],
    [['plan-provider', 'p1', '--model', 'sol'], { type: 'plan-provider', callerCwd: process.cwd(), planId: 'p1', model: 'sol' }],
    [['session-dismiss', 't1'], { type: 'session-dismiss', taskId: 't1' }],
    [['triage-run'], { type: 'triage-run' }],
    [['triage-close', 't1', '--reason', 'no_action'], { type: 'triage-report', ticketId: 't1', action: 'close', reason: 'no_action' }],
  ];
  const results = await Promise.all(commands.map(([args]) => cli(...args)));
  assert.deepEqual(results, commands.map(([, { type }]) => ({ code: 3, out: JSON.stringify({ took: type }), err: '' })));
  const byType = (a: ControlCommand, b: ControlCommand) => a.type.localeCompare(b.type);
  assert.deepEqual(seen.toSorted(byType), commands.map(([, command]) => command).toSorted(byType));
});

test('without a scheduler a control command does its work here, or says why it cannot', async t => {
  const f = dispatchFixture(t);
  const target = { id: 'root', key: 'FIX-1', title: 'Fixture', projectId: 'FIX', status: 'todo', priority: 'none' as const, createdAt: '2026-01-01T00:00:00Z', runnable: true, blockedBy: [], done: false };
  f.store.savePlan({ id: 'p1', state: 'active', tickets: [], model: 'auto', overrideLimits: [], createdAt: '2026-01-01T00:00:00Z', target });
  const [cancelled, phase, triage, usage] = await Promise.all([cli('plan-cancel', 'p1'), cli('phase', 'j1', 'key', 'merge'), cli('triage-retry', 't1'), cli('plan-dismiss', 'p1')]);
  assert.equal(cancelled.code, 0, cancelled.err);
  assert.equal(f.store.plan('p1')!.state, 'cancelled');
  assert.deepEqual(phase, { code: 1, out: '', err: 'The Forge scheduler is not running' });
  assert.deepEqual(triage, { code: 1, out: JSON.stringify({ message: 'The scheduler is not running. Start it to change reports.' }), err: '' });
  assert.deepEqual(usage, { code: 1, out: '', err: 'Usage: forge plan-dismiss PLAN_ID TASK_ID' });
});

test("CLI commands read from JSON on stdin have the same caller checks as flags", async t => {
  const f = dispatchFixture(t), seen = await scheduler(t, f.c.stateDir);
  const answer = { text: 'Ship CSV first.', holdReason: 'Choose a format.', automationReady: false };
  await runFactory(['dispatch', '-'], { ticket: 'FIX-1', overrideLimits: false, answer });
  await runFactory(['plan-override', 'p1', '-'], { overrideLimits: ['idle'] });
  const refused = await runFactory(['plan-provider', 'p1', '-'], { provider: 'codex', model: 'sol' });
  assert.match(refused.data.message, /requires automatic model selection/);
  assert.deepEqual(seen, [
    { type: 'dispatch', options: { manual: true, ticket: 'FIX-1', answer }, callerCwd: process.cwd() },
    { type: 'plan-override', callerCwd: process.cwd(), planId: 'p1', overrideLimits: ['idle'] },
  ]);
});
