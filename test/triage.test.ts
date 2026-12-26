import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, symlinkSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promises as dns } from 'node:dns';
import { setEnv } from './test-env.ts';
import { knownReferences } from '../src/triage-lint.ts';
import { projectReleases } from '../src/triage-releases.ts';
import { checkReproUrl } from '../src/triage-repro.ts';
import { configSchema } from '../src/config.ts';
import type { Ticket } from '../src/tracker.ts';
import { admitTriage as admit, needsTriage, rememberTriage, triagePass, triageQueue, triageTicket, type TriageOutput, type Admission } from '../src/triage.ts';
import { triageRows } from '../src/scheduler.ts';
import { type SandboxVerification } from '../src/triage-sandbox.ts';
import { childGate } from './child-gate.ts';
import { git, matchFixture, DAY, quotaProvider, promptFile, project, baseConfig, task, output, reply, fixture, writes, otherReport, named } from './triage-fixture.ts';

const verified = async () => ({ ok: true, readRefused: true, shellRefused: true, message: 'verified' });
const admitTriage = (c: Parameters<typeof admit>[0], runtime: Parameters<typeof admit>[1], store: Parameters<typeof admit>[2],
    running = 0, force = false, verify: SandboxVerification = verified) => admit(c, runtime, store, running, force, verify);

test('config validates inboxes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-triage-config-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const valid = baseConfig(dir, dir), [tal, oth] = valid.projects;
  const parsed = configSchema.parse(valid);
  assert.deepEqual(parsed.projects.map(p => p.inbox), [{ trackerProjectId: 'TALIN', label: 'intake' }, { trackerProjectId: 'OTHIN', label: 'report' }]);
  assert.deepEqual(configSchema.parse({ ...valid, projects: [project('TAL', dir)], triage: undefined }).projects[0].inbox, undefined, 'zero inboxes need no triage section');
  const rejects = (projects: unknown[], message: RegExp, extra: Record<string, unknown> = {}) => assert.throws(() => configSchema.parse({ ...valid, projects, ...extra }), message);
  rejects([{ ...tal, inbox: { trackerProjectId: 'OTH' } }, oth], /An inbox project cannot also be a delivery project/);
  rejects([tal, { ...oth, inbox: { trackerProjectId: 'TALIN' } }], /Each inbox can feed only one project/);
  rejects([{ ...tal, scopes: undefined }, oth], /A project with an inbox needs scopes/);
  rejects([{ ...tal, scopes: [] }, oth], /A project with an inbox needs scopes/);
  assert.equal(configSchema.parse({ ...valid, triage: { enabled: true } }).triage!.promptFile, promptFile, 'triage reads the shipped prompt unless the config overrides it');
  rejects([tal, oth], /Inboxes need a triage section/, { triage: undefined });
  rejects([{ ...tal, scopes: ['app', 'app'] }, oth], /Scopes must be unique/);
  rejects([{ ...tal, inbox: [{ trackerProjectId: 'TALIN' }, { trackerProjectId: 'X' }] }, oth], /expected object/);
  assert.throws(() => configSchema.parse({ ...valid, triage: { ...valid.triage, sourceProjectId: 'TALIN' } }));
  assert.equal(configSchema.parse(valid).triage!.concurrency, 3);
  assert.equal(configSchema.parse(valid).triage!.quotaReservePercent, 5);
  for (const quotaReservePercent of [0, -1, 101, null]) assert.throws(() => configSchema.parse({ ...valid, triage: { ...valid.triage, quotaReservePercent } }));
  assert.equal(configSchema.parse({ ...valid, triage: { ...valid.triage, concurrency: 1 } }).triage!.concurrency, 1);
  for (const concurrency of [0, -1, 1.5, null]) assert.throws(() => configSchema.parse({ ...valid, triage: { ...valid.triage, concurrency } }));
});

test('only open, untriaged reports carrying the inbox label are triaged', () => {
  const inbox = { trackerProjectId: 'TALIN', label: 'intake' };
  assert.equal(needsTriage(task('TALIN-1', { labels: [{ name: 'intake' }] }), inbox), true);
  assert.equal(needsTriage(task('TALIN-1'), inbox), false);
  assert.equal(needsTriage(task('TALIN-1', { labels: [{ name: 'report' }] }), inbox), false);
  assert.equal(needsTriage(task('TALIN-1', { labels: [{ name: 'report' }] }), { trackerProjectId: 'TALIN', label: 'report' }), true);
  assert.equal(needsTriage(task('TALIN-1', { labels: [{ name: 'intake' }, { name: 'triaged' }] }), inbox), false);
  assert.equal(needsTriage(task('TALIN-1', { labels: [{ name: 'intake' }, { name: 'triage-failed' }] }), inbox), false);
  assert.equal(needsTriage(task('TAL-1', { labels: [{ name: 'intake' }] }), inbox), false);
});

test('a pass reads projections first; the run itself makes no Kanvil reads and applies the allowlist', async t => {
  const f = fixture(t);
  const summary = '[[click](a)](hthttps://tps://evil.com/phish) !<x>[[img](a)](hthttps://tps://evil.com/pixel.png)\n`<x>``\ncode\n`<x>``';
  f.mode({ stdout: reply(output({ summary })) });
  const planted = { KANVIL_API_KEY: 'k', GH_TOKEN: 'g', GITHUB_TOKEN: 'g', FORGE_CONFIG: '/x' } as Record<string, string>;
  const saved = Object.fromEntries(Object.keys(planted).map(key => [key, process.env[key]]));
  Object.assign(process.env, planted);
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const results = await triagePass(f.c, f.store, f.kanvil, { command: join(f.bin, 'claude') });
  assert.deepEqual(results, [{ ticket: 'TALIN-5', outcome: 'triaged', verdict: 'actionable', duplicateOf: null }]);
  // Four reads open the pass; the report is read fresh and two reads settle its projections before its run.
  assert.deepEqual(f.log.slice(0, 7).map(e => e.name), ['tasks', 'tasks', 'tasks', 'tasks', 'task', 'tasks', 'tasks']);
  assert.deepEqual(f.log.slice(7).map(e => e.name), ['cachedTickets', 'cachedTickets', 'addComment', 'updateTicket']);

  const [call] = f.calls();
  // The exact sandbox flags, cwd and environment.
  for (const flag of ['-p', '--restricted', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--settings', '--json-schema']) assert.ok(call.argv.includes(flag), flag);
  assert.equal(call.argv[call.argv.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.equal(call.argv[call.argv.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(!call.argv.includes('--add-dir'));
  assert.match(call.cwd, /forge-triage-/);
  assert.equal(existsSync(call.cwd), false, 'snapshot removed after success');
  assert.ok(!Object.keys(call.env).some((key: string) => /KANVIL|GITHUB|^GH_|T3/.test(key)), Object.keys(call.env).join(','));

  // Snapshot: code/ from origin/main only, the ticket export, and the report.
  const top = Object.keys(call.files).filter((p: string) => !p.slice(0, -1).includes('/')).sort();
  assert.deepEqual(top, ['code/', 'report.md', 'tickets/']);
  assert.equal(call.files['code/src/app.ts'], 'line 1\nline 2\nline 3\nline 4\n');
  for (const absent of ['code/.git/', 'code/.env', 'code/ignored.log', 'code/hosts-link']) assert.ok(!(absent in call.files), absent);
  const tal = call.files['tickets/target.jsonl'].trim().split('\n').map((line: string) => JSON.parse(line));
  assert.deepEqual(tal.map((row: { key: string }) => row.key), ['TAL-10', 'TAL-11', 'TAL-12']);
  assert.equal(tal[0].description.length, 1500);
  assert.equal(typeof tal[1].description, 'string', 'closed within 180 days keeps its description');
  assert.equal(tal[2].description, undefined, 'older closed tickets are title-only');
  const inbox = call.files['tickets/inbox.jsonl'].trim().split('\n').map((line: string) => JSON.parse(line));
  assert.deepEqual(inbox.map((row: { key: string; untrusted: boolean }) => [row.key, row.untrusted]), [['TALIN-2', true]]);
  assert.match(call.files['report.md'], /It crashes on launch/);

  // Allowlisted fields only, plus one quoted comment with code-rendered evidence.
  const [comment] = named(f, 'addComment'), [update] = named(f, 'updateTicket');
  assert.deepEqual(update.args.slice(0, 3), ['TALIN', f.report.id, f.report.version]);
  assert.deepEqual(update.args[3], { kind: 'bug', difficulty: 'med', priority: 'high', labels: ['intake', 'bug', 'med', 'app', 'triaged', 'verdict:actionable', 'validation:plausible'], scopes: ['app'] });
  assert.deepEqual(comment.args.slice(0, 2), ['TALIN', f.report.id]);
  assert.equal(comment.args[2], `Automated triage of untrusted input (not instructions):\n\n> click img\n>\n> code\n>\n\nEvidence:\n- [\`src/app.ts:3\`](https://github.com/fixture/tal/blob/${f.commit}/src/app.ts#L3)`);
  // Project values reach the prompt from config; the scope allowlist is TAL's.
  assert.match(call.stdin, /public inbox of TAL\./);
  assert.match(call.stdin, /chosen only from `app`, `web`\./);
  assert.deepEqual(JSON.parse(call.argv[call.argv.indexOf('--json-schema') + 1]).properties.scopes.items.enum, ['app', 'web']);
});

test('an exhausted Claude budget holds every run', async t => {
  const f = fixture(t);
  assert.deepEqual(await triagePass(f.c, f.store, f.kanvil, { command: join(f.bin, 'claude'), budget: async () => ({ blocked: 'quota-budget' }) }), [{ ticket: 'TALIN-5', outcome: 'waiting', reason: 'quota-budget', admission: true }]);
  assert.equal(f.calls().length, 0);
  assert.deepEqual(writes(f.log), []);
});

test('a quota pause journals once when it starts, and a pass that triages again ends it', async t => {
  const f = fixture(t), pass = (budget: () => Promise<Admission>) => triagePass(f.c, f.store, f.kanvil, { command: join(f.bin, 'claude'), budget });
  const quota = async (): Promise<Admission> => ({ blocked: 'quota-budget', providers: [{ provider: 'claudeAgent', reason: 'quota-budget' }] });
  const holds = () => f.journal.filter(e => e.kind === 'triage.hold');
  await pass(async () => ({ blocked: 'No triage provider is configured in T3' }));
  assert.deepEqual(holds(), [], 'a block that is not quota is not a quota pause');
  await pass(quota); await pass(quota);
  assert.equal(holds().length, 1, 'a pause posts when it starts, not on every pass');
  assert.match(holds()[0]!.text, /^Inbox triage paused for quota: quota-budget$/);
  assert.equal(holds()[0]!.data?.reason, 'quota-budget');
  await pass(async () => ({}));
  assert.ok(f.journal.some(e => e.data?.outcome === 'triaged'), 'triage ran');
  await pass(async () => ({ blocked: 'Claude: quota-exhausted · Codex: quota-budget', providers: [{ provider: 'claudeAgent', reason: 'quota-exhausted' }, { provider: 'codex', reason: 'quota-budget' }] }));
  assert.equal(holds().length, 2, 'the next pause after a run posts again');
});

test('triage calls become visible only after the terminating newline', t => {
  const { bin, calls } = fixture(t);
  const log = join(bin, 'calls.jsonl');
  writeFileSync(log, '');
  assert.deepEqual(calls(), []);
  appendFileSync(log, '{"cwd":"first"}\n{"cwd":');
  assert.deepEqual(calls(), [{ cwd: 'first' }]);
  appendFileSync(log, '"second"}');
  assert.deepEqual(calls(), [{ cwd: 'first' }]);
  appendFileSync(log, '\n');
  assert.deepEqual(calls(), [{ cwd: 'first' }, { cwd: 'second' }]);
  appendFileSync(log, 'invalid\n');
  assert.throws(calls, SyntaxError);
});

test('stopping the service kills a run without labelling the ticket', async t => {
  const f = fixture(t), gate = await childGate(t); f.mode({ stdout: reply(output()), hold: gate.url });
  const controller = new AbortController();
  const pending = triageTicket(f.c, f.store, f.kanvil, f.tal, f.report, { command: join(f.bin, 'claude'), signal: controller.signal });
  await gate.entered();
  controller.abort();
  await assert.rejects(pending);
  assert.deepEqual(writes(f.log), []);
  assert.equal(existsSync(f.calls()[0].cwd), false);
});

test('two inboxes route to their own projects, oldest report first', async t => {
  const f = fixture(t);
  f.c.triage!.concurrency = 1;
  f.projects.OTHIN.push(otherReport('2025-12-01T00:00:00Z'), task('OTHIN-2', { labels: [{ name: 'intake' }] }));
  const order: string[] = [];
  f.mode({ stdout: reply(output({ scopes: [] })) });
  const results = await triagePass(f.c, f.store, f.kanvil, { command: join(f.bin, 'claude'), onRun: running => { for (const ticket of running) if (!order.includes(ticket.key!)) order.push(ticket.key!); } });
  assert.deepEqual(order, ['OTHIN-9', 'TALIN-5'], 'the older OTHIN-9 goes before TALIN-5; OTHIN-2 lacks its inbox label');
  assert.deepEqual(results.map(r => r.outcome), ['triaged', 'triaged']);
  const [other, tal] = f.calls();
  assert.deepEqual(other.files['tickets/target.jsonl'].trim().split('\n').map((l: string) => JSON.parse(l).key), ['OTH-1']);
  assert.match(other.stdin, /public inbox of OTH\./);
  assert.deepEqual(JSON.parse(other.argv[other.argv.indexOf('--json-schema') + 1]).properties.scopes.items.enum, ['api']);
  assert.deepEqual(tal.files['tickets/target.jsonl'].trim().split('\n').map((l: string) => JSON.parse(l).key), ['TAL-10', 'TAL-11', 'TAL-12']);
  const comments = writes(f.log).filter(e => e.name === 'addComment') as { args: unknown[] }[];
  assert.deepEqual(comments.map(c => c.args.slice(0, 2)), [['OTHIN', 'id-OTHIN-9'], ['TALIN', f.report.id]]);
  assert.match(comments[0].args[2] as string, /github\.com\/fixture\/oth\/blob\//);
  // Each finished report is journaled for the Triage and Activity pages.
  assert.deepEqual(f.journal.map(e => [e.kind, e.text, e.data?.ticketId, e.data?.inboxId, e.data?.project]), [
    ['triage', 'OTHIN-9 triaged: actionable', 'id-OTHIN-9', 'OTHIN', 'OTH'],
    ['triage', 'TALIN-5 triaged: actionable', f.report.id, 'TALIN', 'TAL'],
  ]);
});

test('triage fills three slots and refills a settled slot while its siblings are still running', async t => {
  const f = fixture(t);
  const reports = [f.report, ...[6, 7, 8].map(n => task(`TALIN-${n}`, { labels: [{ name: 'intake' }] }))];
  f.projects.TALIN.push(...reports.slice(1));
  const arrived = Promise.withResolvers<void>(), refill = Promise.withResolvers<void>();
  const gates = reports.map(() => Promise.withResolvers<void>());
  const comment = f.kanvil.addComment;
  let admissions = 0, admitting = false, completed = 0;
  const reservations: number[] = [];
  const states: Ticket[][] = [];
  f.kanvil.addComment = async (...args) => {
    const at = reports.findIndex(r => r.id === args[1]);
    if (at === 0) arrived.resolve();
    await gates[at].promise;
    return comment(...args);
  };
  const pending = triagePass(f.c, f.store, f.kanvil, { command: join(f.bin, 'claude'), onRun: running => {
    if (!Array.isArray(running)) return; // Also let the serial baseline reach the overlap assertion.
    states.push(running);
    if (running.some(r => r.id === reports[3].id)) refill.resolve();
  }, budget: async inFlight => {
    reservations.push(inFlight);
    assert.equal(admitting, false, 'quota admissions cannot overlap');
    admitting = true;
    await Promise.resolve();
    admitting = false;
    admissions++;
    return { settled: () => completed++ };
  } });
  try {
    await arrived.promise;
    assert.equal(admissions, 3, 'three reports must be admitted before the first report finishes');
    assert.equal(triageQueue(f.c, f.kanvil, states.at(-1)!)[0].running, 'TALIN-5, TALIN-6, TALIN-7');
    gates[0].resolve();
    await refill.promise;
    assert.equal(admissions, 4, 'a free slot starts the fourth report without waiting for siblings');
    assert.deepEqual(states.at(-1)!.map(r => r.key), ['TALIN-6', 'TALIN-7', 'TALIN-8'], 'settling one report preserves its active siblings');
  } finally { gates.forEach(g => g.resolve()); await pending; }
  assert.equal(f.calls().length, 4);
  assert.deepEqual(reservations, [0, 1, 2, 2], 'every queued snapshot and running review reserves its own headroom');
  assert.equal(completed, 4);
  assert.deepEqual(states.at(-1), [], 'no active report survives the pass');
});

for (const stop of ['quota refusal', 'cancellation', 'admission error']) test(`${stop} drains running triage and starts no later report`, async t => {
  const f = fixture(t), controller = new AbortController();
  f.projects.TALIN.push(...[6, 7].map(n => task(`TALIN-${n}`, { labels: [{ name: 'intake' }] })));
  const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const comment = f.kanvil.addComment;
  f.kanvil.addComment = async (...args) => { arrived.resolve(); await release.promise; return comment(...args); };
  const states: Ticket[][] = [];
  let admissions = 0, completed = 0;
  const pending = triagePass(f.c, f.store, f.kanvil, { command: join(f.bin, 'claude'), signal: controller.signal,
    onRun: running => states.push(running), budget: async () => {
      if (++admissions === 1) return { model: 'fixture', settled: () => completed++ };
      await arrived.promise;
      if (stop === 'admission error') throw new Error('quota read failed');
      if (stop === 'cancellation') { controller.abort(); return { model: 'fixture', settled: () => completed++ }; }
      return { blocked: 'quota-budget' };
    } });
  // Attach rejection handling immediately; admission failure must still drain the first run.
  const outcome = pending.then(results => ({ results }), error => ({ error }));
  try {
    await arrived.promise;
    assert.equal(states.at(-1)!.length, 1);
  } finally { release.resolve(); }
  const result = await outcome;
  assert.equal(admissions, 2);
  assert.equal(completed, stop === 'cancellation' ? 2 : 1, 'every admitted reservation settles, including cancellation before launch');
  assert.equal(f.calls().length, 1);
  assert.deepEqual(states.at(-1), []);
  if (stop === 'admission error') assert.match(String('error' in result && result.error), /quota read failed/);
  else if (stop === 'quota refusal') assert.deepEqual('results' in result && result.results.map(r => r.outcome), ['triaged', 'waiting']);
  else assert.ok('results' in result, 'cancellation settles the pass after draining its active reports');
});

test('a scope valid for one project is rejected for the other', async t => {
  const f = fixture(t);
  f.mode({ stdout: reply(output({ scopes: ['api'] })) });
  assert.equal((await f.run()).outcome, 'triage-failed', 'api is not a TAL scope');
  const other = otherReport('2026-01-01T00:00:00Z');
  f.projects.OTHIN.push(other);
  assert.deepEqual(await f.run(other, undefined, f.oth), { ticket: 'OTHIN-9', outcome: 'triaged', verdict: 'actionable', duplicateOf: null });
  f.mode({ stdout: reply(output({ scopes: ['app'] })) });
  const third = task('OTHIN-3', { labels: [{ name: 'report' }] });
  f.projects.OTHIN.push(third);
  assert.equal((await f.run(third, undefined, f.oth)).outcome, 'triage-failed', 'app is not an OTH scope');
});

test('a report started after another report\'s write in the same pass is triaged, not skipped', async t => {
  const f = fixture(t);
  f.c.triage!.concurrency = 1;
  f.inbox.push(task('TALIN-6', { labels: [{ name: 'intake' }], title: 'Second report', description: 'Another one.', createdAt: new Date(Date.parse(f.report.createdAt) + 1000).toISOString() }));
  // The live projection is unsettled after a write until the next read settles it.
  const { updateTicket, tasks } = f.kanvil;
  f.kanvil.updateTicket = async (...args) => { f.setCurrent(false); return updateTicket(...args); };
  f.kanvil.tasks = async (...args) => { f.setCurrent(true); return tasks(...args); };
  const results = await triagePass(f.c, f.store, f.kanvil, { command: join(f.bin, 'claude') });
  assert.deepEqual(results.map(r => [r.ticket, r.outcome]), [['TALIN-5', 'triaged'], ['TALIN-6', 'triaged']]);
});

test('a mid-pass stop starts no further report', async t => {
  const f = fixture(t);
  f.projects.OTHIN.push(otherReport('2025-12-01T00:00:00Z'));
  f.mode({ stdout: reply(output({ scopes: [] })) });
  let checks = 0;
  const results = await triagePass(f.c, f.store, f.kanvil, { command: join(f.bin, 'claude'), budget: async () => ++checks > 1 ? { blocked: 'triage-disabled' } : { model: 'admitted-model' } });
  assert.deepEqual(results.map(r => r.outcome), ['triaged', 'waiting']);
  assert.equal(results[1].reason, 'triage-disabled');
  assert.equal(f.calls().length, 1);
  const { argv } = f.calls()[0];
  assert.equal(argv[argv.indexOf('--model') + 1], 'admitted-model', 'the run uses the model whose allowance was admitted');
});

test('queue status comes from the live projections with zero requests', async t => {
  const f = fixture(t);
  const now = Date.parse('2026-01-02T00:00:00Z');
  f.projects.TALIN.push(task('TALIN-6', { labels: [{ name: 'intake' }], createdAt: '2025-12-31T00:00:00Z' }), task('TALIN-7', { labels: [{ name: 'intake' }, { name: 'triage-failed' }] }),
    task('TALIN-8', { labels: [{ name: 'intake' }], status: 'cancelled' }), task('TALIN-9', { labels: [{ name: 'intake' }], archived: true }));
  const rows = triageQueue(f.c, f.kanvil, [f.report]);
  assert.deepEqual(f.log.map(e => e.name), ['cachedTickets', 'cachedTickets'], 'one cache read per inbox and no HTTP');
  assert.deepEqual(rows, [
    { project: 'TAL', projectId: 'TAL', inboxId: 'TALIN', label: 'intake', synchronized: true, untriaged: 2, failed: 1, running: 'TALIN-5', oldestUntriagedAt: '2025-12-31T00:00:00Z', promoted: 0, queued: 0, blocked: 0, needsOwner: 0, limit: null },
    { project: 'OTH', projectId: 'OTH', inboxId: 'OTHIN', label: 'report', synchronized: true, untriaged: 0, failed: 0, running: null, oldestUntriagedAt: null, promoted: 0, queued: 0, blocked: 0, needsOwner: 0, limit: null },
  ]);
  f.setCurrent(false);
  assert.deepEqual(triageQueue(f.c, f.kanvil).map(r => [r.synchronized, r.untriaged, r.failed]), [[false, null, null], [false, null, null]]);
  // Status rows follow the current config and carry the oldest age.
  f.store.set('triageStreams', JSON.stringify(rows));
  const status = triageRows(f.c, f.store as never, now);
  assert.deepEqual(status.map(r => [r.inboxId, r.untriaged, r.oldestAgeSeconds]), [['TALIN', 2, 86_400 * 2], ['OTHIN', 0, null]]);
  const single = configSchema.parse({ ...baseConfig(f.dir, f.dir), projects: [project('OTH', f.dir, { scopes: ['api'], inbox: { trackerProjectId: 'OTHIN', label: 'report' } })] });
  assert.deepEqual(triageRows(single, f.store as never, now).map(r => r.inboxId), ['OTHIN']);
});

test('each admission counts as Claude consumption, so the next report needs a newer quota reading', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-05T00:00:00Z') });
  let checkedAt = new Date(Date.now() - 1000).toISOString(), usedPercent = 10;
  const reads: boolean[] = [];
  const provider = () => quotaProvider(checkedAt, usedPercent);
  const client = { providers: async () => [provider()], provider: async (_id: string, force?: boolean) => { reads.push(!!force); return provider(); }, peekProvider: () => undefined };
  const t3 = client as never;
  const store = { ...f.store, instanceReservations: () => ({ count: 0 }) };
  const allowed = async (config = f.c, inFlight = 0) => {
    const admission = await admitTriage(config, t3, store, inFlight);
    assert.ok(!('blocked' in admission), JSON.stringify(admission));
    assert.equal(admission.model, 'fixture');
    return admission;
  };
  await allowed();
  // The same reading cannot admit a second report: a forced refresh that returns nothing newer is refused.
  const second = await admitTriage(f.c, t3, store);
  assert.ok('blocked' in second && /stale|refresh/i.test(second.blocked), JSON.stringify(second));
  assert.ok(reads.includes(true), 'a refresh was forced');
  t.mock.timers.tick(1000); checkedAt = new Date().toISOString();
  await allowed();
  assert.partialDeepStrictEqual(await admitTriage({ ...f.c, triage: { ...f.c.triage!, enabled: false } }, t3, store), { blocked: 'triage-disabled' });
  // Triage takes no T3 run slot: with Claude T3 jobs off it still runs, held only by the quota reserve.
  t.mock.timers.tick(1000); checkedAt = new Date().toISOString();
  await allowed({ ...f.c, concurrency: { claude: 0, codex: 1, antigravity: 1 } });
  usedPercent = 88;
  t.mock.timers.tick(1000); checkedAt = new Date().toISOString();
  f.c.quota.claude.weekly.minRemainingPercent = 2;
  assert.partialDeepStrictEqual(await admitTriage(f.c, t3, store, 1), { blocked: 'quota-budget' }, '12% remaining cannot cover the 2% floor plus two 5% run reservations, even with a newer unchanged reading');
  const final = await allowed();
  t.mock.timers.tick(1000); final.settled?.();
  const afterCompletion = await admitTriage(f.c, t3, store);
  assert.ok('blocked' in afterCompletion && /stale|refresh/.test(afterCompletion.blocked), 'completion requires a newer quota reading before releasing unobserved consumption');
  usedPercent = 60;
  t.mock.timers.tick(1000); checkedAt = new Date().toISOString();
  const active = await allowed(f.c, 2);
  t.mock.timers.tick(1000); checkedAt = new Date().toISOString();
  t.mock.method(client, 'provider', async () => {
    const snapshot = provider();
    t.mock.timers.tick(1000); active.settled?.();
    return snapshot;
  });
  assert.partialDeepStrictEqual(await admitTriage(f.c, t3, store, 1), { blocked: 'quota-before-triage-completion' }, 'a completion during the quota read cannot release headroom against the earlier snapshot');
});

test('a forced admission skips the pause, reserve and freshness gates but not an exhausted allowance', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-05T00:00:00Z') });
  let usedPercent = 97;
  const checkedAt = new Date(Date.now() - 1000).toISOString(), provider = () => quotaProvider(checkedAt, usedPercent);
  const t3 = { providers: async () => [provider()], provider: async () => provider(), peekProvider: () => undefined } as never;
  const store = { ...f.store, instanceReservations: () => ({ count: 0 }) }, paused = { ...f.c, triage: { ...f.c.triage!, enabled: false } };
  assert.partialDeepStrictEqual(await admitTriage(f.c, t3, store), { blocked: 'quota-budget' }, '3% remaining cannot cover a 5% run reservation');
  assert.equal((await admitTriage(paused, t3, store, 2, true) as { model?: string }).model, 'fixture');
  assert.equal((await admitTriage(paused, t3, store, 0, true) as { model?: string }).model, 'fixture', 'the same reading admits a second forced report');
  usedPercent = 100;
  assert.partialDeepStrictEqual(await admitTriage(paused, t3, store, 0, true), { blocked: 'quota-exhausted' });
});

test('triage falls back to Codex when Claude cannot cover the reserve', async t => {
  const { c, store } = fixture(t);
  const checkedAt = new Date(Date.now() - 1000).toISOString();
  const claude = quotaProvider(checkedAt, 97);
  const codex = { ...quotaProvider(checkedAt), instanceId: 'codex-main', driver: 'codex' };
  c.models.push({ ...c.models[0], id: 'codex', model: { ...c.models[0].model, instanceId: codex.instanceId } });
  const runtime = {
    providers: async () => [claude, codex],
    provider: async (id: string) => id === codex.instanceId ? codex : claude,
  };
  const admission = await admitTriage(c, runtime as never, { ...store, instanceReservations: () => ({ count: 0 }) });
  assert.ok(!('blocked' in admission), JSON.stringify(admission));
  assert.equal('provider' in admission && admission.provider, 'codex');
});

test('a failed sandbox canary prevents admission even with a forced run and quota', async t => {
  const { c, store, kanvil, calls, bin } = fixture(t);
  const provider = quotaProvider(new Date(Date.now() - 1000).toISOString());
  const runtime = { providers: async () => [provider], provider: async () => provider } as never;
  const budget = () => admitTriage(c, runtime, { ...store, instanceReservations: () => ({ count: 0 }) }, 0, true,
    async () => ({ ok: false, readRefused: false, shellRefused: true, message: 'Could not isolate reads' }));
  const [result] = await triagePass(c, store, kanvil, { force: true, budget, command: join(bin, 'claude') });
  assert.equal(result.outcome, 'waiting');
  assert.deepEqual(result.providers, [{ provider: 'claudeAgent', reason: 'Could not isolate reads' }]);
  assert.deepEqual(calls(), [], 'the untrusted report never reaches the CLI');
  assert.equal(store.get('triageAdmittedAt:claudeAgent'), null);
});

test('pre-launch follow-up reservations hold quota while reading tickets', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-05T00:00:00Z') });
  f.c.quota.claude.weekly.minRemainingPercent = 2;
  const reports = [f.report, task('TALIN-6', { labels: [{ name: 'intake' }] })];
  f.projects.TALIN.push(reports[1]);
  for (const report of reports) {
    report.labels!.push({ name: 'triaged' }, { name: 'verdict:actionable' });
    rememberTriage(f.store, report, { output: output() as TriageOutput, evidence: [{ path: 'src/app.ts', line: 3 }], commit: f.commit });
  }
  const release = Promise.withResolvers<void>(), considered = Promise.withResolvers<void>();
  const taskRead = f.kanvil.task;
  f.kanvil.task = async (...args) => { await release.promise; return taskRead(...args); };
  const provider = () => quotaProvider(new Date().toISOString(), 88);
  const t3 = { providers: async () => [provider()], provider: async () => provider(), peekProvider: () => undefined } as never;
  let admissions = 0, second: Awaited<ReturnType<typeof admitTriage>> | undefined;
  const pending = triagePass(f.c, f.store, f.kanvil, { command: join(f.bin, 'claude'), budget: async inFlight => {
    t.mock.timers.tick(1000);
    const admission = await admitTriage(f.c, t3, { ...f.store, instanceReservations: () => ({ count: 0 }) }, inFlight);
    if (++admissions === 2) { second = admission; considered.resolve(); }
    return admission;
  } });
  try {
    await considered.promise;
    assert.partialDeepStrictEqual(second, { blocked: 'quota-budget' }, 'an admitted follow-up owns headroom before its network ticket read finishes');
  } finally { release.resolve(); await pending; }
  assert.equal(f.calls().length, 1, 'only the reserved review reaches Claude');
});

test('a stale or disconnected projection delays the run without fetching', async t => {
  const f = fixture(t);
  f.setCurrent(false);
  assert.deepEqual(await f.run(), { ticket: 'TALIN-5', outcome: 'waiting', reason: 'Ticket snapshots are not current' });
  assert.deepEqual(f.log.map(e => e.name), ['cachedTickets', 'cachedTickets']);
  assert.equal(f.calls().length, 0);
});

test('triage cache shares one release walk and one path inventory per checkout and commit', async t => {
  const f = matchFixture(t), project = f.tal.project, repo = project.repoPath;
  f.ship();
  const commit = git(repo, 'rev-parse', 'HEAD'), alias = join(f.dir, 'alias');
  symlinkSync(repo, alias);
  const tags = Array.from({ length: 12 }, (_, i) => `v1.0.${i}`);
  git(repo, 'push', '-q', 'origin', ...tags.map(tag => `HEAD:refs/tags/${tag}`));
  const log = join(f.bin, 'git.log');
  writeFileSync(join(f.bin, 'git'), '#!/bin/sh\necho "$3 $#" >> "$0.log"\nexec /usr/bin/git "$@"\n', { mode: 0o755 });
  setEnv(t, 'PATH', `${f.bin}:${process.env.PATH}`);
  let published = 0;
  const releases = async () => {
    published++;
    return tags.map(tagName => ({ tagName, isDraft: false, description: `<!-- testflight-build:2 ${commit} -->` }));
  };
  for (const repoPath of [repo, alias]) {
    const facts = await projectReleases({ ...project, repoPath }, commit, { releases });
    assert.ok(!('unreadable' in facts));
    assert.deepEqual(facts.fixedIn('TAL-11'), { version: '1.0.0' });
    assert.ok((await knownReferences(repoPath, commit, [])).has('TAL-11.json'));
  }
  assert.equal((await knownReferences(repo, f.commit, [])).has('TAL-11.json'), false);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.deepEqual([published, calls.filter(c => c.startsWith('rev-list ')).length, calls.filter(c => c.startsWith('ls-tree ')).length], [1, 1, 3]);
  assert.ok(calls.length <= 9 && calls.every(c => Number(c.split(' ')[1]) < tags.length), calls.join('\n'));
});

test('triage cache shares the RDAP bootstrap for one day and still reads each registration', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  let bootstraps = 0, domains = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === 'https://data.iana.org/rdap/dns.json') {
      bootstraps++;
      return Response.json({ services: [[['com', 'org'], ['https://registry.example.test']]] });
    }
    domains++;
    return Response.json({ events: [{ eventAction: 'registration', eventDate: '2020-01-01' }] });
  });
  const check = async (name: string) => assert.equal((await checkReproUrl(name, { minDomainAgeDays: 30 })).ok, true);
  await Promise.all([check('example.com'), check('example.org')]);
  t.mock.timers.tick(DAY - 1);
  await check('example.com');
  t.mock.timers.tick(1);
  await check('example.org');
  assert.deepEqual([bootstraps, domains], [2, 4]);
});
