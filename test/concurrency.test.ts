import { projectRuns, v2Thread } from './v2-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configSchema, loadConfig } from '../src/config.ts';
import { saveSettings } from '../src/settings.ts';
import { writeAtomic } from '../src/operations.ts';
import { busyProviders, fullLabel } from '../src/scheduler.ts';
import type { Job } from '../src/store.ts';

test('run limits default safely for old settings and persist independent edits', () => {
  const { concurrency, ...legacy } = loadConfig(fileURLToPath(new URL('../config.example.jsonc', import.meta.url)));
  const dir = mkdtempSync(join(tmpdir(), 'factory-concurrency-')), file = join(dir, 'config.jsonc');
  try {
    writeFileSync(file, JSON.stringify(legacy));
    const base = loadConfig(file);
    assert.deepEqual(base.concurrency, { claude: 1, codex: 1, antigravity: 1 });
    const next = { ...base, maxValidating: 5, concurrency: { claude: 3, codex: 2, antigravity: 4 } };
    saveSettings({ base, config: next }, file);
    assert.deepEqual(loadConfig(file).concurrency, next.concurrency);
    assert.equal(loadConfig(file).maxValidating, 5);
    assert.throws(() => saveSettings({ base, config: next }, file), /Settings changed/);
    const paused = { ...next, concurrency: { claude: 0, codex: 0, antigravity: 0 } };
    saveSettings({ base: next, config: paused }, file);
    assert.deepEqual(loadConfig(file).concurrency, { claude: 0, codex: 0, antigravity: 0 });
    for (const value of [-1, 1.5, Infinity])
      assert.throws(() => configSchema.parse({ ...base, concurrency: { claude: value, codex: 1, antigravity: 1 } }));
    // Legacy files without quota.antigravity default cleanly and survive partial budget edits.
    const { antigravity: _drop, ...legacyQuota } = paused.quota;
    writeFileSync(file, JSON.stringify({ ...paused, concurrency: { claude: 1, codex: 1 }, quota: legacyQuota }));
    const loaded = loadConfig(file);
    assert.equal(loaded.concurrency.antigravity, 1);
    assert.deepEqual(loaded.quota.antigravity, { fiveHour: { reservePercent: 50, minRemainingPercent: 10 }, weekly: { reservePercent: 50, minRemainingPercent: 10 } });
    const edited = structuredClone(loaded);
    edited.quota.antigravity.weekly.reservePercent = 35;
    saveSettings({ base: loaded, config: edited }, file);
    assert.deepEqual(loadConfig(file).quota.antigravity, edited.quota.antigravity);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('capacity counts active, resumed and uncertain runs but releases waiting and completed runs', () => {
  const job = (id: string, state: Job['state'], driver = 'codex') => ({ id, threadId: id, state, providerDriver: driver }) as Job;
  const limits = { claude: 2, codex: 3, antigravity: 1 }, instances = new Map<string, string>();
  const jobs = [job('a', 'running'), job('b', 'dispatching'), job('wait', 'waiting'), job('done', 'complete')];
  assert.equal(busyProviders(jobs, [], instances, 30, limits).has('codex'), false);
  const resumed = v2Thread({ id: 'wait', providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'fixture' }, status: 'running', activeRunId: 'run' });
  assert.equal(busyProviders(jobs, projectRuns([resumed]), instances, 30, limits).has('codex'), true);
  assert.equal(busyProviders(jobs, [], instances, 30, limits, new Map([['codex', 1]])).has('codex'), true);
  assert.deepEqual([...busyProviders([...jobs, job('unknown', 'dispatching', 'unknown')], [], instances, 30, limits)].sort(), ['antigravity', 'claudeAgent', 'codex']);
  const finished = [job('done', 'complete'), job('gone', 'dismissed')];
  const executingThreads = finished.map(j => v2Thread({ id: j.threadId, providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'fixture' }, status: 'running', activeRunId: 'run' }));
  for (const snapshot of [[], executingThreads])
    assert.equal(busyProviders(finished, projectRuns(snapshot), instances, 30, { claude: 1, codex: 1, antigravity: 1 }).size, 0, 'finished runs hold no slot with a missing or executing thread');
});

test('capacity looks up threads only for unfinished runs', () => {
  let lookups = 0;
  const job = (id: string, state: Job['state']) => new Proxy({ id, threadId: id, state, providerDriver: 'codex' } as Job, {
    get: (target, key) => (key === 'threadId' && lookups++, Reflect.get(target, key)),
  });
  const jobs = [...Array.from({ length: 1000 }, (_, i) => job(`old-${i}`, 'dismissed')), job('a', 'running'), job('b', 'running')];
  assert.equal(busyProviders(jobs, projectRuns([v2Thread({ id: 'a' })]), new Map(), 30, { claude: 2, codex: 2, antigravity: 2 }).has('codex'), true);
  assert.equal(lookups, 2, 'dismissed runs never reach the thread lookup');
});

test('full label blocks retain waiting resource reservations independently of provider capacity', () => {
  const c = loadConfig(fileURLToPath(new URL('../config.example.jsonc', import.meta.url)));
  const projectId = c.projects[0].trackerProjectId;
  // Structured limits are the new opt-in; numbers retain running-only behavior.
  c.projects[0].labelLimits = { app: { limit: 2, mode: 'full' }, web: 2 };
  const jobs = ['one', 'two'].map(id => ({ id, threadId: id, projectId, state: 'waiting', labels: ['app', 'web'], providerDriver: 'codex' }) as Job);
  const ticket = { projectId, labels: [{ name: 'app' }] };
  const threads = jobs.map(j => v2Thread({ id: j.threadId, pendingRuntimeRequest: { kind: 'user_input' }, pendingBackgroundTasks: [{ kind: 'command', taskId: 'simulator' }] }));
  for (const snapshot of [[], threads]) {
    assert.equal(fullLabel(c, jobs, projectRuns(snapshot), ticket), 'app', 'two human-waiting app runs must block a third resource user');
    assert.equal(fullLabel(c, jobs, projectRuns(snapshot), { projectId, labels: [{ name: 'web' }] }), undefined, 'a running block releases waiting jobs');
    assert.equal(fullLabel(c, jobs, projectRuns(snapshot), { ...ticket, projectId: 'another-project' }), undefined);
    assert.equal(busyProviders(jobs, projectRuns(snapshot), new Map(), 30).has('codex'), false, 'provider capacity still releases human waits');
  }
  for (const state of ['complete', 'dismissed'] as const) {
    jobs[0].state = state;
    assert.equal(fullLabel(c, jobs, projectRuns(threads), ticket), undefined, `${state} frees a full-block slot`);
  }
  jobs[0].state = 'dispatching';
  assert.equal(fullLabel(c, jobs, [], ticket), 'app', 'uncertain dispatches retain reservations');
  jobs[0].projectId = 'another-project';
  assert.equal(fullLabel(c, jobs, [], ticket), undefined, 'only the same project counts');
});

test('provider and running label slots release a run only while its pull request checks run elsewhere', () => {
  const c = loadConfig(fileURLToPath(new URL('../config.example.jsonc', import.meta.url)));
  const projectId = c.projects[0].trackerProjectId;
  c.projects[0].labelLimits = { app: 1 };
  const jobs = [{ id: 'one', threadId: 'one', projectId, state: 'running', labels: ['app'], providerDriver: 'codex' } as Job];
  const command = { taskId: 'build', kind: 'command' }, monitor = { taskId: 'monitor', kind: 'monitor' };
  const watched = [{ url: 'https://github.com/fixture/repo/pull/1', source: 'explicit', watch: { checksPending: true } }];
  for (const [name, thread, held] of [
    ['a local command', { pendingBackgroundTasks: [command] }, 'app'],
    ['a local command beside watched checks', { pendingBackgroundTasks: [command, monitor], pullRequests: watched }, 'app'],
    ['a monitor with no watched pull request', { pendingBackgroundTasks: [monitor] }, 'app'],
    ['watched checks alone', { pendingBackgroundTasks: [monitor], pullRequests: watched }, undefined],
  ] as const) {
    const runs = projectRuns([v2Thread({ id: 'one', updatedAt: new Date().toISOString(), ...thread })]);
    assert.equal(fullLabel(c, jobs, runs, { projectId, labels: [{ name: 'app' }] }), held, name);
    assert.equal(busyProviders(jobs, runs, new Map(), 30).has('codex'), Boolean(held), `${name} matches provider occupancy`);
  }
});

test('label block modes validate and persist alongside legacy numeric limits', () => {
  const base = loadConfig(fileURLToPath(new URL('../config.example.jsonc', import.meta.url)));
  base.projects[0].labelLimits = { app: 2, web: 1 };
  const dir = mkdtempSync(join(tmpdir(), 'factory-label-modes-')), file = join(dir, 'config.jsonc');
  try {
    writeFileSync(file, JSON.stringify(base));
    const input = structuredClone(base);
    input.projects[0].labelLimits.app = { limit: 2, mode: 'full' };
    const next = configSchema.parse(input);
    saveSettings({ base, config: next }, file);
    assert.deepEqual(loadConfig(file).projects[0].labelLimits, { app: { limit: 2, mode: 'full' }, web: 1 });
    const running = structuredClone(next);
    running.projects[0].labelLimits.app = { limit: 0, mode: 'running' };
    saveSettings({ base: next, config: running }, file);
    assert.deepEqual(loadConfig(file).projects[0].labelLimits.app, { limit: 0, mode: 'running' });
    for (const invalid of [{ limit: -1, mode: 'full' }, { limit: 1.5, mode: 'full' }, { limit: 2, mode: 'unknown' }, { limit: 2 }, { limit: 2, mode: 'full', extra: true }]) {
      assert.throws(() => configSchema.parse({ ...input, projects: [{ ...input.projects[0], labelLimits: { app: invalid } }] }));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only a watched pull request frees its provider until T3 queues or resumes it', () => {
  for (const driver of ['claudeAgent', 'codex', 'antigravity']) {
    const jobs = [{ id: 'job', threadId: 'owned', state: 'running', providerDriver: driver } as Job];
    const command = { taskId: 'validation', kind: 'command' };
    const watch = { taskId: 'pull-request-watch:1', kind: 'monitor' };
    const watched = [{ url: 'https://github.com/fixture/repo/pull/1', source: 'explicit', watch: { checksPending: true } }];
    const blocked = (overrides = {}) => busyProviders(jobs, projectRuns([v2Thread({
      id: 'owned', pendingBackgroundTasks: [watch], pullRequests: watched, ...overrides,
    })]), new Map(), 30).has(driver);
    assert.equal(blocked(), false, `${driver}: pending CI can outlive the idle timeout without reserving an implementation slot`);
    assert.equal(blocked({ pendingBackgroundTasks: [command], pullRequests: [] }), true, `${driver}: local command holds the provider slot`);
    assert.equal(blocked({ pendingBackgroundTasks: [command, watch] }), true, `${driver}: local command beside watched checks holds the slot`);
    assert.equal(blocked({ pendingBackgroundTasks: [watch], pullRequests: [] }), true, `${driver}: non-PR monitor holds the slot`);
    assert.equal(blocked({ pullRequests: [{ url: 'https://github.com/fixture/repo/pull/1', source: 'explicit', watch: { checksPending: false } }] }), true, `${driver}: expired watch holds the slot until reconciled`);
    assert.equal(blocked({ status: 'queued' }), true);
    assert.equal(blocked({ activeRunId: 'resumed' }), true);
    assert.equal(blocked({ pendingBackgroundTasks: [watch, { taskId: 'worker', kind: 'subagent' }] }), true);
    assert.equal(blocked({ pendingBackgroundTasks: [] }), true, 'unconfirmed handoff');
    jobs[0].state = 'dispatching';
    assert.equal(blocked(), true, 'launch reservation');
  }
});

test('remote Kanvil origins require TLS before bearer credentials can be used', () => {
  const base = loadConfig(fileURLToPath(new URL('../config.example.jsonc', import.meta.url)));
  for (const url of ['http://kanvil.example.test', 'http://192.0.2.10:8080', 'http://localhost.example.test']) {
    assert.equal(configSchema.safeParse({ ...base, tracker: { ...base.tracker, url } }).success, false, `plaintext remote origin must be rejected: ${url}`);
  }
});

test('Kanvil permits HTTPS and loopback-only HTTP development origins', () => {
  const base = loadConfig(fileURLToPath(new URL('../config.example.jsonc', import.meta.url)));
  for (const url of ['https://kanvil.example.test', 'http://localhost:3774', 'http://127.0.0.1:3774', 'http://[::1]:3774']) {
    assert.equal(configSchema.safeParse({ ...base, tracker: { ...base.tracker, url } }).success, true, `supported secure or local origin: ${url}`);
  }
});

test("a settings save never takes over another writer's temporary file, and a failed write leaves none behind", t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-atomic-')), file = join(dir, 'config.jsonc');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(file, readFileSync(new URL('../config.example.jsonc', import.meta.url)));
  writeFileSync(`${file}.tmp`, 'another writer');
  const base = loadConfig(file);
  saveSettings({ base, config: { ...base, maxValidating: 7 } }, file);
  assert.equal(loadConfig(file).maxValidating, 7);
  assert.equal(readFileSync(`${file}.tmp`, 'utf8'), 'another writer');
  mkdirSync(join(dir, 'taken'));
  assert.throws(() => writeAtomic(join(dir, 'taken'), 'text'), { code: 'EISDIR' });
  assert.deepEqual(readdirSync(dir).sort(), ['config.jsonc', 'config.jsonc.tmp', 'taken']);
});
