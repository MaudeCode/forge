import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ticket } from '../src/tracker.ts';
import { resolveReport, triageTicket, triageRulesVersion } from '../src/triage.ts';
import { promptFile, nextVersion, task, output, reply, fixture, feedbackFixture, feedback, promotable, safe, pass, named, current, labelsOf, seed, withLimits, conflict, conflictOn, seen } from './triage-fixture.ts';

test('an owner decision is dropped when the report left the inbox after the projection was read', async t => {
  const f = fixture(t), failed = { labels: [{ name: 'intake' }, { name: 'triage-failed' }] };
  f.projects.TALIN.push(task('TALIN-6', failed), task('TALIN-7', failed));
  conflictOn(f, 'TALIN-6', () => ({ archived: true }));
  conflictOn(f, 'TALIN-7', t => ({ labels: t.labels!.filter(l => l.name !== 'intake') }));
  assert.equal(await resolveReport(f.c, f.store, f.kanvil, current(f, 'TALIN-6').id, 'close'), null);
  assert.equal(await resolveReport(f.c, f.store, f.kanvil, current(f, 'TALIN-7').id, 'retry'), null);
  assert.equal(named(f, 'updateTicket').length, 2, 'neither write is repeated on the fresh ticket');
  assert.deepEqual([current(f, 'TALIN-6').status, labelsOf(current(f, 'TALIN-7'))], ['todo', ['triage-failed']]);
});

test('a report closed while triage ran is left closed, with no failure and no saved plan', async t => {
  const f = fixture(t);
  conflictOn(f, 'TALIN-5', () => ({ status: 'cancelled' }));
  const result = await f.run().catch(error => ({ outcome: 'error', reason: String(error) }));
  assert.deepEqual(result, { ticket: 'TALIN-5', outcome: 'closed', reason: 'closed during triage' });
  const updates = named(f, 'updateTicket');
  assert.equal(updates.length, 1, 'no retry onto a closed ticket');
  assert.ok(!updates.some(e => ((e.args[3] as { labels?: string[] }).labels ?? []).includes('triage-failed')));
  assert.equal(current(f, 'TALIN-5').status, 'cancelled');
  assert.equal(f.store.get(`triagePlan:${f.report.id}`), null);
});

test('a report edited while triage ran is written once more on its fresh version, keeping the edit', async t => {
  const f = fixture(t);
  conflictOn(f, 'TALIN-5', seen);
  const result = await f.run().catch(error => ({ outcome: 'error', reason: String(error) }));
  assert.equal(result.outcome, 'triaged');
  const updates = named(f, 'updateTicket'), [first, retry] = updates;
  assert.equal(updates.length, 2);
  assert.equal(first.args[2], f.report.version);
  assert.equal(retry.args[2], current(f, 'TALIN-5').version! - 1, 'the retry sends the refetched version');
  assert.notEqual(retry.args[4], first.args[4], 'the retry has a request ID of its own');
  const changes = retry.args[3] as Record<string, unknown>;
  assert.deepEqual(changes.labels, ['intake', 'seen', 'bug', 'med', 'app', 'triaged', 'verdict:actionable', 'validation:plausible']);
  assert.deepEqual([changes.kind, changes.difficulty, changes.priority, changes.scopes], ['bug', 'med', 'high', ['app']]);
  assert.ok(labelsOf(current(f, 'TALIN-5')).includes('seen'));
  assert.equal(f.calls().length, 1);
});

test('a saved plan survives a version change: the next pass applies it without a new session or duplicate comment', async t => {
  const f = fixture(t);
  // The apply fails for another reason after someone edited the report, so the next pass reads a new version.
  conflictOn(f, 'TALIN-5', seen, 1, () => new Error('Kanvil connection failed'));
  await assert.rejects(f.run(), /Kanvil connection failed/);
  f.mode({ stdout: reply(output({ summary: 'A different answer.' })) });
  const result = await f.run(current(f, 'TALIN-5'));
  assert.equal(result.outcome, 'triaged');
  assert.equal(f.calls().length, 1, 'the saved plan is reused');
  const comments = named(f, 'addComment');
  assert.equal(comments.length, 2);
  assert.deepEqual(comments[1].args, comments[0].args, 'the comment request repeats exactly, so Kanvil keeps one comment');
  assert.ok(labelsOf(current(f, 'TALIN-5')).includes('seen'));
});

test('a failure label written over a concurrent edit is retried on the fresh version', async t => {
  const f = fixture(t);
  f.mode({ stdout: reply({ verdict: 'nonsense' }) });
  conflictOn(f, 'TALIN-5', seen);
  const result = await f.run().catch(error => ({ outcome: 'error', reason: String(error) }));
  assert.equal(result.outcome, 'triage-failed');
  const retry = named(f, 'updateTicket').at(-1)!;
  assert.deepEqual(retry.args[3], { labels: ['intake', 'seen', 'triage-failed'] });
  assert.deepEqual(labelsOf(current(f, 'TALIN-5')), ['intake', 'seen', 'triage-failed']);
});

test('a released promotion settles an edited report and publishes its feedback', async t => {
  const f = feedbackFixture(t);
  f.mode({ stdout: reply(promotable()), review: safe });
  await pass(f);
  conflictOn(f, 'TALIN-5', () => {
    assert.equal(current(f, 'TAL-100').automationReady, true);
    return { description: 'Updated crash steps', labels: [{ name: 'intake' }, { name: 'seen' }] };
  });
  const [result] = await pass(f);
  assert.equal(result.outcome, 'promoted');
  const inbox = current(f, 'TALIN-5');
  assert.equal(inbox.status, 'done');
  assert.equal(inbox.description, 'Updated crash steps');
  assert.ok(labelsOf(inbox).includes('promoted') && labelsOf(inbox).includes('seen'));
  assert.deepEqual(feedback(f), [{ disposition: 'promoted', targetId: 'id-TAL-100' }]);
  assert.equal(f.created.size, 1);
});

test('a report whose text changed while triage ran keeps no stale verdict and is triaged again', async t => {
  const f = fixture(t);
  f.mode({ stdout: reply(output({ verdict: 'spam', validation: 'not-applicable', scopes: [] })) });
  conflictOn(f, 'TALIN-5', () => ({ description: 'It crashes on launch, corrected with steps.' }));
  const result = await f.run().catch(error => ({ outcome: 'error', reason: String(error) }));
  assert.deepEqual(result, { ticket: 'TALIN-5', outcome: 'waiting', reason: 'report changed during triage' });
  assert.equal(named(f, 'updateTicket').length, 1, 'the old verdict is not written onto the changed report');
  assert.deepEqual([current(f, 'TALIN-5').status, labelsOf(current(f, 'TALIN-5'))], ['todo', ['intake']]);
  assert.equal(f.store.get(`triagePlan:${f.report.id}`), null);
  f.mode({ stdout: reply(output()) });
  assert.equal((await f.run(current(f, 'TALIN-5'))).outcome, 'triaged');
  assert.equal(f.calls().length, 2, 'the changed report gets its own session');
});

test('a promotion outcome is not written onto a report whose text changed meanwhile', async t => {
  const f = fixture(t);
  f.mode({ stdout: reply(promotable()), review: reply({ safe: false, reason: 'Unclear change.' }) });
  await pass(f);
  conflictOn(f, 'TALIN-5', () => ({ title: 'App crashes on launch after update' }));
  const [result] = await pass(f);
  assert.deepEqual(result, { ticket: 'TALIN-5', outcome: 'waiting', reason: 'report changed during triage' });
  assert.ok(!labelsOf(current(f, 'TALIN-5')).includes('promotion-blocked'));
  assert.equal(f.store.get(`triageOutput:${f.report.id}`), null, 'the old output is dropped, so the report is triaged again');
});

// Stale pass reads ---------------------------------------------------------------
// A pass that starts straight after another pass's writes can read the inbox before it shows them.
const staleInbox = (f: ReturnType<typeof fixture>, stale: Ticket[]) => {
  const tasks = f.kanvil.tasks;
  f.kanvil.tasks = async (...args) => { const live = await tasks(...args); return args[0] === 'TALIN' ? stale : live; };
};

test('a report triaged since the pass read it goes on to promotion, not a second triage', async t => {
  const f = fixture(t), stale = [...f.projects.TALIN];
  f.mode({ stdout: reply(promotable()), review: safe });
  await pass(f);
  staleInbox(f, stale);
  assert.deepEqual((await pass(f)).map(r => r.outcome), ['promoted']);
  assert.equal(f.calls().length, 2, 'the triage and the safety review ran, no second triage');
  assert.equal(named(f, 'createTicket').length, 1);
});

test('a report promoted since the pass read it as awaiting promotion starts no run', async t => {
  const f = fixture(t);
  f.mode({ stdout: reply(promotable()), review: safe });
  await pass(f);
  const stale = [...f.projects.TALIN];
  assert.equal((await pass(f))[0].outcome, 'promoted');
  staleInbox(f, stale);
  assert.deepEqual(await pass(f), []);
  assert.equal(f.calls().length, 2, 'only the triage and the safety review ran');
  assert.equal(f.journal.length, 2);
});

test('reports triaged since the pass read promote one at a time, so the daily limit holds', async t => {
  const f = fixture(t);
  f.mode({ stdout: reply(promotable()), review: safe });
  const reports = seed(f, 'TALIN', 2);
  staleInbox(f, reports.map(r => ({ ...r, labels: [{ name: 'intake' }] })));
  const results = await pass(f, { now: () => Date.parse('2026-02-01T00:00:00Z') }, withLimits(f, 1));
  assert.deepEqual(results.map(r => r.outcome), ['promoted', 'promotion-queued']);
  assert.equal(named(f, 'createTicket').length, 1);
});

test('an apply refused for a reused request ID drops its plan and labels nothing', async t => {
  const f = fixture(t);
  f.kanvil.addComment = async (...args) => { f.log.push({ name: 'addComment', args }); throw conflict('idempotency_conflict'); };
  const result = await triageTicket(f.c, f.store, f.kanvil, f.tal, f.report, { command: join(f.bin, 'claude') }).catch(error => ({ outcome: 'error', reason: String(error) }));
  assert.equal(result, undefined);
  assert.equal(f.store.get(`triagePlan:${f.report.id}`), null, 'the next pass has no plan to replay');
  assert.equal(named(f, 'updateTicket').length, 0, 'no triage-failed label');
});

// A tracker that refuses writes ---------------------------------------------------
// The factory's key lost its write scope: every write to the inbox fails the same way until the owner fixes the key.
const refused = () => Object.assign(new Error('Kanvil request failed (HTTP 403, insufficient_scope)'), { status: 403, code: 'insufficient_scope' });
const refuseWrites = (f: ReturnType<typeof fixture>) => {
  const accept = { updateTicket: f.kanvil.updateTicket, addComment: f.kanvil.addComment }, gate = { refusing: true };
  f.kanvil.updateTicket = async (...args) => { if (gate.refusing) throw refused(); return accept.updateTicket(...args); };
  f.kanvil.addComment = async (...args) => { if (gate.refusing) throw refused(); return accept.addComment(...args); };
  return gate;
};

test('a tracker refusing writes holds the inbox once, with one journal entry naming the reason, and runs the model once', async t => {
  const f = fixture(t), holds = new Map<string, string>();
  refuseWrites(f);
  for (let i = 0; i < 3; i++) await pass(f, { holds });
  assert.equal(f.calls().length, 1);
  const held = f.journal.filter(e => e.kind === 'triage.hold');
  assert.equal(held.length, 1, 'one hold for the inbox, not one failure per report per pass');
  assert.match(held[0].text, /insufficient_scope/);
  assert.deepEqual([held[0].data?.inboxId, held[0].data?.cause], ['TALIN', 'tracker']);
  assert.deepEqual([...holds.keys()], ['TALIN'], 'the other inbox is not held');
  assert.equal(f.journal.filter(e => e.kind === 'triage').length, 0);
});

test('a failure the refusing tracker could not label is never triaged again, and is labelled without a run once writes are accepted', async t => {
  const f = fixture(t), gate = refuseWrites(f), holds = new Map<string, string>();
  // Each restart tries again: the saved plan runs out of attempts, then the failure is kept in the factory's own store.
  for (let i = 0; i < 6; i++) { holds.clear(); await pass(f, { holds }); }
  assert.equal(f.calls().length, 1, 'the report is not triaged again');
  gate.refusing = false; holds.clear();
  assert.deepEqual((await pass(f, { holds })).map(r => [r.outcome, r.reason]), [['triage-failed', 'Applying triage failed: [insufficient_scope]: Kanvil request failed (HTTP 403, insufficient_scope)']]);
  assert.ok(labelsOf(current(f, 'TALIN-5')).includes('triage-failed'));
  assert.equal(f.calls().length, 1);
});

test("the owner's retry makes a failure the refusing tracker could not label eligible again", async t => {
  const f = fixture(t), gate = refuseWrites(f), holds = new Map<string, string>();
  f.mode({ stdout: reply({ verdict: 'nonsense' }) });
  await pass(f, { holds });
  gate.refusing = false; holds.clear();
  f.mode({ stdout: reply(output()) });
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'retry');
  assert.equal((await pass(f, { holds }))[0].outcome, 'triaged');
  assert.equal(f.calls().length, 2);
});

test("the owner's retry during a pass wins over the kept failure that pass queued", async t => {
  const f = fixture(t), gate = refuseWrites(f), holds = new Map<string, string>();
  f.mode({ stdout: reply({ verdict: 'nonsense' }) });
  await pass(f, { holds });
  gate.refusing = false; holds.clear();
  f.mode({ stdout: reply(output()) });
  // An older report is admitted first; the owner retries the failed one while that admission is pending.
  f.projects.TALIN.push(task('TALIN-1', { labels: [{ name: 'intake' }], createdAt: '2025-01-01T00:00:00Z' }));
  let retried = false;
  const budget = async () => {
    if (!retried) { retried = true; await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'retry'); }
    return {};
  };
  await pass(f, { holds, budget });
  assert.ok(!labelsOf(current(f, 'TALIN-5')).includes('triage-failed'), 'the queued failure is not written back over the retry');
  assert.equal((await pass(f, { holds })).find(r => r.ticket === 'TALIN-5')?.outcome, 'triaged', 'the next pass triages it again');
});

test('a failure the refusing tracker could not label is kept until the report text changes', async t => {
  const f = fixture(t), holds = new Map<string, string>();
  refuseWrites(f);
  f.mode({ stdout: reply({ verdict: 'nonsense' }) });
  await pass(f, { holds });
  for (let i = 0; i < 2; i++) { holds.clear(); await pass(f, { holds }); }
  assert.equal(f.calls().length, 1, 'the failed report is not triaged again');
  const at = f.projects.TALIN.findIndex(t => t.key === 'TALIN-5');
  f.projects.TALIN[at] = { ...f.projects.TALIN[at], description: 'It crashes on launch, every time.', version: nextVersion() };
  holds.clear(); await pass(f, { holds });
  assert.equal(f.calls().length, 2, 'the changed report is triaged again');
});

test('a dead end decided under older triage rules is triaged once more after the rules change, and only once', async t => {
  const f = fixture(t), file = join(f.dir, 'inbox-triage.md'), labels = (...names: string[]) => names.map(name => ({ name }));
  writeFileSync(file, readFileSync(promptFile, 'utf8'));
  const c = { ...f.c, triage: { ...f.c.triage!, promptFile: file } };
  // Under rules A: TALIN-5 ends in needs-info, then TALIN-1 is triaged actionable and its promotion is blocked.
  f.mode({ stdout: reply(output({ verdict: 'needs-info' })) });
  assert.deepEqual((await pass(f, {}, c)).map(r => [r.ticket, r.verdict]), [['TALIN-5', 'needs-info']]);
  f.projects.TALIN.push(task('TALIN-1', { labels: labels('intake'), title: 'Settings crash', description: 'Settings crash on open.' }));
  f.mode({ stdout: reply(promotable()), review: reply({ safe: false, reason: 'The ticket asks to change the release script.' }) });
  await pass(f, {}, c);
  assert.deepEqual((await pass(f, {}, c)).map(r => [r.ticket, r.outcome]), [['TALIN-1', 'promotion-blocked']]);
  // Decided before rules were recorded: a needs-info report, and outcomes that stay where they are.
  const untouched = [task('TALIN-7', { labels: labels('intake', 'triaged', 'verdict:actionable', 'promoted') }),
    task('TALIN-8', { labels: labels('intake', 'triaged', 'verdict:actionable', 'needs-owner'), holdReason: 'Promotion needs the owner: research' }),
    task('TALIN-9', { labels: labels('intake', 'triaged', 'verdict:duplicate') })];
  f.projects.TALIN.push(task('TALIN-6', { labels: labels('intake', 'triaged', 'verdict:needs-info') }), ...untouched);
  const runs = f.calls().length, before = named(f, 'updateTicket').length;

  // Rules B: each dead end is requeued and triaged once, and the same verdict again leaves it there.
  appendFileSync(file, '\nA revised rule.\n');
  f.mode({ stdout: reply(output({ verdict: 'needs-info' })) });
  const rerun = await pass(f, {}, c);
  assert.deepEqual(rerun.map(r => [r.ticket, r.outcome, r.verdict]).toSorted(), [['TALIN-1', 'triaged', 'needs-info'], ['TALIN-5', 'triaged', 'needs-info'], ['TALIN-6', 'triaged', 'needs-info']]);
  assert.equal(f.calls().length, runs + 3, 'one model run per requeued report');
  assert.ok(!labelsOf(current(f, 'TALIN-1')).includes('promotion-blocked'), 'the blocked promotion is cleared with its verdict');
  const touched = new Set(named(f, 'updateTicket').slice(before).map(e => e.args[1]));
  for (const t of [...untouched, current(f, 'TALIN-3'), current(f, 'TALIN-2')]) assert.ok(!touched.has(t.id), `${t.key} is left alone`);
  assert.deepEqual(await pass(f, {}, c), [], 'a second pass under the same rules requeues nothing');
  assert.equal(f.calls().length, runs + 3);
});

test('the triage rules version follows the prompt content and the installed factory, and nothing else', t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-triage-rules-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'inbox-triage.md');
  writeFileSync(file, 'Triage the report.\n');
  const a = triageRulesVersion(file, 'v1.0.0');
  assert.equal(triageRulesVersion(file, 'v1.0.0'), a, 'a restart with the same factory and prompt keeps the version');
  assert.notEqual(triageRulesVersion(file, 'v1.0.1'), a, 'a new factory version changes it');
  writeFileSync(file, 'Triage the report carefully.\n');
  assert.notEqual(triageRulesVersion(file, 'v1.0.0'), a, 'new prompt content changes it');
});

test('a failure labelled after the triage rules changed is still triaged once under the new rules', async t => {
  const f = fixture(t), gate = refuseWrites(f), holds = new Map<string, string>(), file = join(f.dir, 'inbox-triage.md');
  writeFileSync(file, readFileSync(promptFile, 'utf8'));
  const c = { ...f.c, triage: { ...f.c.triage!, promptFile: file } };
  f.mode({ stdout: reply({ verdict: 'nonsense' }) });
  await pass(f, { holds }, c);
  // Writes come back after an upgrade: the failure decided under the old rules is labelled without a run, then triaged once.
  gate.refusing = false; holds.clear();
  appendFileSync(file, '\nA revised rule.\n');
  f.mode({ stdout: reply(output({ verdict: 'needs-info' })) });
  assert.deepEqual((await pass(f, { holds }, c)).map(r => r.outcome), ['triage-failed']);
  assert.equal(f.calls().length, 1);
  assert.deepEqual((await pass(f, { holds }, c)).map(r => [r.outcome, r.verdict]), [['triaged', 'needs-info']]);
  assert.equal(f.calls().length, 2);
  assert.deepEqual(await pass(f, { holds }, c), []);
});
