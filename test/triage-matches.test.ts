import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { resolveReport, triageRulesVersion } from '../src/triage.ts';
import { git, promptFile, task, named, current, feedback, matchFixture } from './triage-fixture.ts';

test('a report from a version that already has the fix is checked again and becomes a related ticket, never a duplicate', async t => {
  const f = matchFixture(t, '1.9.1'); f.ship('v1.9.0'); f.says();
  assert.deepEqual((await f.look()).map(r => [r.outcome, r.recheck]), [['waiting', true]]);
  assert.equal(f.calls()[0].files['tickets/target.jsonl'].split('\n').map((l: string) => l && JSON.parse(l)).find((l: { key: string }) => l.key === 'TAL-11').fixedIn, '1.9.0');
  assert.deepEqual([f.row().data.stage, f.row().data.confirmation, f.relations(), named(f, 'updateTicket')], ['working', undefined, [], []], 'nothing is written or offered before the check');
  f.says(f.defect);
  assert.deepEqual((await f.look()).map(r => r.verdict), ['actionable']);
  assert.match(f.calls()[1].stdin, /TAL-11 is not available as duplicateOf/);
  assert.deepEqual((await f.look()).map(r => r.outcome), ['promoted']);
  assert.match(String((named(f, 'createTicket')[0].args[1] as { description: string }).description), /Possible regression of TAL-11, first released in 1\.9\.0, reported from 1\.9\.1\./);
  assert.deepEqual(f.relations(), [['id-TAL-100', 'id-TAL-11', 'related'], ['id-TALIN-5', 'id-TAL-100', 'duplicate']], 'the report has one relation, to the new ticket');
  assert.equal(f.calls().length, 3, 'the first run, one check and the safety review');
});

test('a possible regression whose check finds no defect goes to the owner with that finding, and a retry is one run', async t => {
  const f = matchFixture(t, '1.9.1'); f.ship('v1.9.0'); f.says();
  await f.look(); await f.look();
  const reason = 'the code shows no defect, but TAL-11 was first released in 1.9.0, reported from 1.9.1';
  assert.deepEqual([f.row().text, f.row().data.stage, f.row().data.confirmation], [`TALIN-5 needs the owner: ${reason}`, 'owner', undefined]);
  assert.deepEqual(f.relations(), []);
  assert.deepEqual(await f.look(), [], 'later passes leave it to the owner');
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'retry');
  assert.deepEqual((await f.look()).map(r => r.outcome), ['needs-owner']);
  assert.equal(f.calls().length, 3, 'the same text never needs a second extra run');
});

test('a finished ticket with no known release is settled by one look at the code', async t => {
  const fixed = matchFixture(t); fixed.says();
  await fixed.look(); await fixed.look();
  assert.match(fixed.calls()[1].stdin, /no release of its change is known/);
  assert.equal((await fixed.confirm())?.state, 'written');
  assert.deepEqual([fixed.relations(), feedback(fixed)], [[['id-TALIN-5', 'id-TAL-11', 'duplicate']], [{ disposition: 'confirmed_duplicate', targetId: 'id-TAL-11' }]]);

  const broken = matchFixture(t); broken.says();
  await broken.look(); broken.says(broken.defect); await broken.look(); await broken.look();
  assert.match(String((named(broken, 'createTicket')[0].args[1] as { description: string }).description), /TAL-11 was finished, but this problem is still in the code\./);
  assert.deepEqual(broken.relations()[0], ['id-TAL-100', 'id-TAL-11', 'related']);
});

test('Not a duplicate after a code check makes a ticket that is not related to the rejected match', async t => {
  const f = matchFixture(t); f.says();
  await f.look(); await f.look();
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'promote');
  f.says(f.defect); await f.look(); await f.look();
  assert.equal(current(f, 'TALIN-5').status, 'done');
  assert.ok(!f.relations().some(relation => relation[2] === 'related'));
});

test('a problem already fixed on the branch is confirmed against the ticket that fixed it', async t => {
  const f = matchFixture(t, '1.9.0'); f.ship(); git(join(f.dir, 'checkout'), 'push', '-q', 'origin', 'HEAD~1:refs/tags/v1.9.0');
  f.says({ verdict: 'already-exists' });
  await f.look();
  assert.deepEqual([f.row().data.verdict, f.row().data.duplicateOf], ['duplicate', 'TAL-11']);
  await f.confirm();
  assert.deepEqual(feedback(f), [{ disposition: 'confirmed_duplicate', targetId: 'id-TAL-11' }]);
});

test('a report waits without a model run while releases cannot be read', async t => {
  const f = matchFixture(t, '1.9.1'); f.ship('v1.9.0'); f.says();
  const [held] = await f.look({ releases: async () => { throw new Error('offline'); } });
  assert.deepEqual([held.outcome, /^releases cannot be read/.test(held.reason!), f.calls().length, named(f, 'updateTicket').length], ['waiting', true, 0, 0]);
  assert.equal((await f.look())[0].recheck, true, 'the next pass that reads them goes on');
});

test('a match to a cancelled ticket is the owner\'s decision and names its reason', async t => {
  const f = matchFixture(t); f.says({ duplicateOf: 'TAL-12' });
  await f.look();
  assert.deepEqual([f.row().text, f.row().data.confirmation, f.relations()], ['TALIN-5 needs the owner: TAL-12 covers this problem and was cancelled', undefined, []]);
});

test('a report matching another one waits for it without a run, then takes the ticket it led to', async t => {
  const f = matchFixture(t), other = task('TALIN-6', { labels: [{ name: 'intake' }, { name: 'triaged' }, { name: 'verdict:needs-info' }] });
  f.projects.TALIN.push(other); f.store.set('triageRules:id-TALIN-6', triageRulesVersion(promptFile)); f.says({ duplicateOf: 'TALIN-6' });
  await f.look();
  // The wait is in the store alone, so it outlives the process, and a pass the quota stops still looks.
  const blocked = { budget: async () => ({ blocked: 'quota-budget' }) };
  assert.deepEqual((await f.look(blocked)).map(r => r.reason), ['waiting for TALIN-6']);
  assert.deepEqual([f.row().text, f.row().data.stage, f.row().data.waitsOn, f.relations()], ['TALIN-5 waiting for TALIN-6', 'working', 'TALIN-6', []]);
  await resolveReport(f.c, f.store, f.kanvil, other.id, 'promote');
  f.says(f.defect); await f.look(); await f.look();
  assert.equal(current(f, 'TALIN-6').status, 'done');
  assert.deepEqual((await f.look(blocked)).map(r => r.duplicateOf), ['TAL-100']);
  await f.confirm();
  assert.deepEqual(f.relations().filter(([id]) => id === 'id-TALIN-5'), [['id-TALIN-5', 'id-TAL-100', 'duplicate']]);
  assert.deepEqual(feedback(f).at(-1), { disposition: 'confirmed_duplicate', targetId: 'id-TAL-100' });
  assert.equal(f.calls().length, 3, 'one run per report and one safety review');
});

test('a match to a closed report takes its confirmed or recorded ticket, and the owner decides when it has none', async t => {
  const settle: Record<string, (f: ReturnType<typeof matchFixture>) => Promise<unknown>> = {
    'TAL-10': async f => { f.says({ duplicateOf: 'TAL-10' }); await f.look({ only: new Set(['id-TALIN-6']) }); await f.confirm('TALIN-6'); },
    // Promoted before confirmed feedback was on: only the tracker's relation names its ticket.
    'TAL-13': async f => { f.projects.TALIN[1] = { ...f.projects.TALIN[1], status: 'done', labels: [{ name: 'intake' }, { name: 'promoted' }] }; f.target.push(task('TAL-13')); f.kanvil.duplicateOf = async () => 'id-TAL-13'; },
    none: f => resolveReport(f.c, f.store, f.kanvil, 'id-TALIN-6', 'close'),
  };
  for (const [expected, close] of Object.entries(settle)) {
    const f = matchFixture(t); f.projects.TALIN.push(task('TALIN-6', { labels: [{ name: 'intake' }] }));
    await close(f);
    f.says({ duplicateOf: 'TALIN-6' }); await f.look(); await f.look();
    if (expected === 'none') assert.deepEqual([f.row().text, f.relations()], ['TALIN-5 needs the owner: TALIN-6 describes the same problem and closed without a ticket', []]);
    else assert.deepEqual([f.row().data.duplicateOf, f.relations().at(-1)], [expected, ['id-TALIN-5', `id-${expected}`, 'duplicate']]);
  }
});

test('of two reports that match each other the older goes ahead and the younger takes its ticket', async t => {
  const f = matchFixture(t); f.projects.TALIN.push(task('TALIN-6', { labels: [{ name: 'intake' }], createdAt: '2026-02-01T00:00:00Z' }));
  f.says({ duplicateOf: 'TALIN-6' }); await f.look({ only: new Set(['id-TALIN-5']) });
  f.says({ duplicateOf: 'TALIN-5' }); await f.look({ only: new Set(['id-TALIN-6']) });
  f.says(f.defect); await f.look();
  assert.ok(!f.calls()[2].files['tickets/inbox.jsonl'].includes('TALIN-6'), 'the older report cannot match the one waiting for it again');
  await f.look(); await f.look();
  assert.deepEqual([current(f, 'TALIN-5').status, f.row('TALIN-6').data.duplicateOf], ['done', 'TAL-100']);
});

test('an inbox without confirmed feedback keeps the model\'s own verdict and reads no releases', async t => {
  const f = matchFixture(t, '1.9.1'); f.ship('v1.9.0'); f.tal.inbox.feedbackOutcomes = undefined;
  f.says({ verdict: 'already-exists' });
  assert.deepEqual(await f.look({ releases: async () => { throw new Error('releases were read'); } }), [{ ticket: 'TALIN-5', outcome: 'triaged', verdict: 'already-exists', duplicateOf: 'TAL-11' }]);
  assert.ok(!f.calls()[0].files['tickets/target.jsonl'].includes('fixedIn'));
  await resolveReport(f.c, f.store, f.kanvil, f.report.id, 'close'); await f.look();
  assert.deepEqual(named(f, 'addComment').map(e => e.args[0]), ['TALIN'], 'and its reports add nothing to a ticket');
});
