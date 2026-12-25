import test from 'node:test';
import assert from 'node:assert/strict';
import { commandFor } from '../src/control.ts';
import { inboxes, openReports, resolveReport, needsTriage } from '../src/triage.ts';
import { feedbackTarget } from '../src/triage-feedback.ts';
import { task, output, reply, fixture, MARKER, promotable, safe, pass, named, current, labelsOf, feedbackFixture, feedback, checks, conflict, conflictOn, seen } from './triage-fixture.ts';

test('feedback recovers a committed promotion after an interrupted handoff without another create', async t => {
  const f = feedbackFixture(t);
  f.mode({ stdout: reply(promotable()), review: safe });
  await pass(f);
  const send = f.kanvil.setFeedbackOutcome!;
  f.kanvil.setFeedbackOutcome = async (...args) => { f.log.push({ name: 'offline', args }); throw new Error(MARKER); };
  assert.equal((await pass(f))[0].outcome, 'promoted');
  const closed = current(f, 'TALIN-5');
  assert.equal(closed.status, 'done');
  f.kanvil.setFeedbackOutcome = send;
  await pass(f);
  await pass(f);
  assert.deepEqual(named(f, 'feedback').map(e => e.args.slice(0, 4)), [
    ['TALIN', f.report.id, closed.version, { disposition: 'promoted', targetId: 'id-TAL-100' }],
  ]);
  assert.deepEqual(named(f, 'offline')[0].args, named(f, 'feedback')[0].args);
  assert.equal(named(f, 'createTicket').length, 1);
  assert.ok(!JSON.stringify(f.journal).includes(MARKER));
});
async function suggestDuplicate(f: ReturnType<typeof fixture>, key = 'TAL-10') {
  f.mode({ stdout: reply(output({ verdict: 'duplicate', duplicateOf: key })) });
  await pass(f);
  // Even after the event ages out, the confirmation must name exactly the target shown.
  const rows = openReports(f.c, f.kanvil, [], [], f.store);
  return rows.map(row => {
    assert.equal(row.data.duplicateOf, key);
    assert.ok(row.data.confirmation);
    return { ticketId: row.data.ticketId, confirmation: row.data.confirmation };
  });
}

test('feedback requires an explicit current confirmation for each report sharing a target', async t => {
  const f = feedbackFixture(t);
  f.inbox.push(task('TALIN-6', { labels: [{ name: 'intake' }] }));
  const matches = await suggestDuplicate(f);
  assert.equal(matches.length, 2);
  assert.deepEqual(feedback(f), []);
  for (const { ticketId, confirmation } of matches) {
    assert.equal(await resolveReport(f.c, f.store, f.kanvil, ticketId, 'close', { ...confirmation, targetId: 'id-TAL-11' }), null);
    const command = commandFor(['triage-close', ticketId, '--confirm-duplicate', 'id-TAL-10', String(confirmation.version)]);
    assert.ok(command?.type === 'triage-report');
    await resolveReport(f.c, f.store, f.kanvil, command.ticketId, command.action, command.confirmation);
  }
  assert.deepEqual(named(f, 'feedback').map(e => [e.args[1], e.args[3]]), [
    ['id-TALIN-5', { disposition: 'confirmed_duplicate', targetId: 'id-TAL-10' }],
    ['id-TALIN-6', { disposition: 'confirmed_duplicate', targetId: 'id-TAL-10' }],
  ]);
});

test('feedback never transfers an owner confirmation to a newer report version', async t => {
  const f = feedbackFixture(t), [candidate] = await suggestDuplicate(f);
  conflictOn(f, 'TALIN-5', seen);
  assert.equal(await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'close', candidate.confirmation), null);
  await pass(f);
  assert.equal(current(f, 'TALIN-5').status, 'todo');
  assert.deepEqual(feedback(f), []);
});

test('feedback clears a reopened duplicate and accepts a corrected target only after re-triage and confirmation', async t => {
  const f = feedbackFixture(t), [first] = await suggestDuplicate(f);
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'close', first.confirmation);
  f.inbox[0] = { ...f.inbox[0], status: 'todo', version: f.inbox[0].version! + 1 };
  await pass(f);
  assert.equal(feedback(f).at(-1), null);
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'retry');
  f.target.push(task('TAL-13'));
  const [second] = await suggestDuplicate(f, 'TAL-13');
  assert.equal(await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'close', first.confirmation), null);
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'close', second.confirmation);
  assert.deepEqual(feedback(f).at(-1), { disposition: 'confirmed_duplicate', targetId: 'id-TAL-13' });
});

test('feedback removes a rejected candidate before publishing a verified manual promotion', async t => {
  const f = feedbackFixture(t);
  await suggestDuplicate(f);
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'promote');
  assert.deepEqual(named(f, 'removeRelation').map(e => e.args.slice(0, 2)), [['TALIN', 'edge-id-TAL-10']]);
  assert.deepEqual(feedback(f), [null]);
  f.mode({ stdout: reply(promotable()), review: safe });
  await pass(f);
  assert.deepEqual(feedback(f), [null]);
  await pass(f);
  assert.deepEqual(feedback(f), [null, { disposition: 'promoted', targetId: 'id-TAL-100' }]);
});

test('feedback treats a plain close of a tentative match as neutral', async t => {
  const f = feedbackFixture(t);
  await suggestDuplicate(f);
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'close');
  assert.deepEqual(feedback(f), [{ disposition: 'closed', reason: 'no_action' }]);
});

function loseUpdateResponse(f: ReturnType<typeof fixture>) {
  const update = f.kanvil.updateTicket;
  let receipt: unknown, original: unknown;
  f.kanvil.updateTicket = async (...args) => {
    if (receipt) { assert.deepEqual(args, original); return receipt; }
    original = args;
    receipt = await update(...args);
    throw new Error('connection lost');
  };
}

test('feedback restores a tentative match after losing the committed verdict response', async t => {
  const f = feedbackFixture(t);
  loseUpdateResponse(f);
  f.mode({ stdout: reply(output({ verdict: 'duplicate', duplicateOf: 'TAL-10' })) });
  assert.equal((await pass(f))[0].outcome, 'error');
  assert.ok(labelsOf(f.inbox[0]).includes('verdict:duplicate'));
  await pass(f);
  const [row] = openReports(f.c, f.kanvil, [], [], f.store);
  assert.deepEqual(row.data.confirmation, { targetId: 'id-TAL-10', version: f.inbox[0].version });
  assert.deepEqual(feedback(f), []);
  assert.equal(f.calls().length - checks(f).length, 1, 'the report is not triaged again');
});

test('feedback recovers the original report receipt when close committed but its response was lost', async t => {
  const f = feedbackFixture(t);
  loseUpdateResponse(f);
  await assert.rejects(resolveReport(f.c, f.store, f.kanvil, f.report.id, 'close'), /connection lost/);
  assert.deepEqual(feedback(f), []);
  await pass(f);
  assert.deepEqual(feedback(f), [{ disposition: 'closed', reason: 'no_action' }]);
});

test('feedback keeps a pending close when a second owner acts on an old projection', async t => {
  const f = feedbackFixture(t), send = f.kanvil.setFeedbackOutcome!;
  f.kanvil.setFeedbackOutcome = async () => { throw new Error('offline'); };
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'close');
  f.kanvil.cachedTickets = () => [f.report];
  const update = f.kanvil.updateTicket;
  f.kanvil.updateTicket = async () => { throw conflict(); };
  assert.equal(await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'retry'), null);
  f.kanvil.updateTicket = update;
  f.kanvil.setFeedbackOutcome = send;
  await pass(f);
  assert.deepEqual(feedback(f), [{ disposition: 'closed', reason: 'no_action' }]);
});

test('feedback drops a stale pending write without retrying at the new version', async t => {
  const f = feedbackFixture(t), send = f.kanvil.setFeedbackOutcome!;
  f.kanvil.setFeedbackOutcome = async () => { throw new Error('offline'); };
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'close');
  const closed = f.inbox[0];
  f.inbox[0] = { ...closed, version: closed.version! + 1 };
  f.kanvil.setFeedbackOutcome = send;
  await pass(f);
  await pass(f);
  assert.deepEqual(named(f, 'feedback').map(e => e.args[2]), [closed.version]);
});

test('feedback leaves other inboxes alone and an unsupported endpoint cannot hold triage', async t => {
  const f = feedbackFixture(t), holds = new Map<string, string>();
  f.projects.OTHIN.push(task('OTHIN-1', { labels: [{ name: 'report' }] }));
  f.kanvil.setFeedbackOutcome = async (...args) => { f.log.push({ name: 'unsupported', args }); throw Object.assign(new Error(MARKER), { status: 404 }); };
  f.mode({ stdout: reply(output({ verdict: 'spam', validation: 'not-applicable', scopes: [] })) });
  await pass(f, { holds });
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'close');
  assert.deepEqual(named(f, 'unsupported').map(e => [e.args[0], e.args[3]]), [['TALIN', { disposition: 'closed', reason: 'no_action' }]]);
  assert.deepEqual([current(f, 'TALIN-5').status, f.projects.OTHIN[0].status], ['cancelled', 'cancelled'], 'the inbox without confirmed feedback still cancels its spam');
  assert.equal(holds.size, 0);
});

test('a spam verdict publishes nothing until the owner confirms it, and Not spam triages it again', async t => {
  const f = feedbackFixture(t);
  f.mode({ stdout: reply(output({ verdict: 'spam', validation: 'not-applicable', scopes: [] })) });
  assert.equal((await pass(f)).find(r => r.ticket === 'TALIN-5')?.ownerConfirms, true, 'the result asks the owner to confirm');
  assert.deepEqual(feedback(f), [], 'followers hear nothing from the model verdict');
  assert.equal(current(f, 'TALIN-5').status, 'todo');
  const row = openReports(f.c, f.kanvil, [], [], f.store).find(r => r.data.ticket === 'TALIN-5');
  assert.deepEqual([row?.data.stage, row?.data.outcome, row?.data.verdict, row?.data.feedback], ['owner', 'triaged', 'spam', true]);
  await pass(f);
  assert.deepEqual(feedback(f), [], 'later passes leave a spam verdict waiting for the owner');
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'retry');
  assert.ok(needsTriage(current(f, 'TALIN-5'), inboxes(f.c)[0].inbox), 'Not spam sends the report through triage again');
  assert.deepEqual(feedback(f), [null], 'Not spam only clears the report\'s association, as every retry does');
  await pass(f);
  assert.equal((await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'close'))?.state, 'written');
  assert.equal(current(f, 'TALIN-5').status, 'cancelled');
  assert.deepEqual(feedback(f), [null, { disposition: 'closed', reason: 'no_action' }], 'Confirm spam publishes the closure');
});

test('the owner close publishes the reason chosen in the CLI or the web app', async t => {
  for (const reason of ['cannot_reproduce', 'out_of_scope', 'no_action'] as const) {
    const f = feedbackFixture(t);
    const command = commandFor(['triage-close', f.report.id, '--reason', reason]);
    assert.ok(command?.type === 'triage-report');
    assert.equal((await resolveReport(f.c, f.store, f.kanvil, command.ticketId, command.action, command.confirmation, command.reason))?.state, 'written');
    assert.deepEqual(feedback(f), [{ disposition: 'closed', reason }]);
  }
  assert.equal(commandFor(['triage-close', 'id', '--reason', 'fixed']), undefined, 'an unknown reason is refused');
  assert.equal(commandFor(['triage-retry', 'id', '--reason', 'out_of_scope']), undefined, 'only a close takes a reason');
});

test('a ticket a published feedback outcome points at is a feedback target, and so is the ticket it was merged into', async t => {
  const f = feedbackFixture(t);
  const store = { ...f.store, values: (prefix: string) => [...f.values].filter(([key]) => key.startsWith(prefix)).map(([, value]) => value) };
  f.mode({ stdout: reply(promotable()), review: safe });
  await pass(f);
  assert.equal((await pass(f))[0].outcome, 'promoted');
  // TAL-100 was merged into TAL-13 and that into TAL-14; TAL-20 and TAL-21 are duplicates of each other.
  const merged: Record<string, string[]> = { 'id-TAL-14': ['id-TAL-13'], 'id-TAL-13': ['id-TAL-100'], 'id-TAL-20': ['id-TAL-21'], 'id-TAL-21': ['id-TAL-20'] };
  const followed = (id: string) => feedbackTarget(store, { duplicatesOf: async (_projectId, ticketId) => merged[ticketId] ?? [] }, 'TAL', id);
  assert.deepEqual(await Promise.all(['id-TAL-100', 'id-TAL-14', 'id-TAL-10', 'id-TAL-20'].map(followed)), [true, true, false, false]);
});
