import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dispatchFixture, serviceFixture } from './dispatch-fixture.ts';
import { configSchema, loadConfig } from '../src/config.ts';
import { saveSettings } from '../src/settings.ts';
import { cycle, dismissDeletedJob } from '../src/scheduler.ts';
import { fixture, json, snapshot, ticket, until } from './tracker-fixture.ts';
import { ReadContext } from '../src/read-context.ts';
import type { Tracker } from '../src/tracker.ts';

// Kanvil stays behind src/kanvil.ts: no other source file names its client, error, schema or record type.
test('only the Kanvil module imports Kanvil, its error, its schema or its record type', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url)), forbidden = new Set(['Kanvil', 'KanvilTaskNotFound', 'taskSchema', 'Task']);
  const offenders = readdirSync(src).filter(file => file.endsWith('.ts') && file !== 'kanvil.ts').flatMap(file =>
    [...readFileSync(src + file, 'utf8').matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'([^']+)'/g)].flatMap(([, names]) =>
      names.split(',').map(name => name.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]).filter(name => forbidden.has(name)).map(name => `${file}: ${name}`)));
  assert.deepEqual(offenders, []);
});

test('an unmodified config naming Kanvil directly loads as the tracker config', () => {
  const legacy = loadConfig(fileURLToPath(new URL('./fixtures/legacy-config.jsonc', import.meta.url)));
  assert.deepEqual(legacy.tracker, { kind: 'kanvil', url: 'https://kanvil.example.com', workspaceId: 'YOUR_WORKSPACE_ID' });
  assert.equal(legacy.projects[0].trackerProjectId, 'YOUR_KANVIL_PROJECT_ID');
  assert.equal('kanvil' in legacy, false);
  const current = loadConfig(fileURLToPath(new URL('../config.example.jsonc', import.meta.url)));
  assert.deepEqual({ ...legacy, projects: legacy.projects.map(p => ({ ...p, trackerProjectId: 'id' })) }, { ...current, projects: current.projects.map(p => ({ ...p, trackerProjectId: 'id' })) }, 'the legacy file reads as the current example');
  const { trackerProjectId, ...named } = legacy.projects[0];
  const project = { ...named, kanvilId: 'app', kanvilWorkspaceId: 'other', scopes: ['app'], inbox: { kanvilId: 'inbox' } };
  const parsed = configSchema.parse({ ...current, triage: { promptFile: '/p.md' }, projects: [project] });
  assert.deepEqual([parsed.projects[0].trackerProjectId, parsed.projects[0].trackerWorkspaceId, parsed.projects[0].inbox?.trackerProjectId], ['app', 'other', 'inbox']);
});

test('the first settings save rewrites a legacy file to the tracker keys', t => {
  const f = dispatchFixture(t), path = process.env.FORGE_CONFIG!;
  const { tracker, projects, ...rest } = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...rest, kanvil: { url: tracker.url, workspaceId: tracker.workspaceId }, projects: projects.map(({ trackerProjectId, ...p }: { trackerProjectId: string }) => ({ ...p, kanvilId: trackerProjectId })) }, null, 2));
  const base = loadConfig(path), next = { ...base, idleMinutes: base.idleMinutes + 1 };
  saveSettings({ base, config: next }, path);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal('kanvil' in saved, false); assert.equal('kanvilId' in saved.projects[0], false);
  assert.deepEqual(saved.tracker, f.c.tracker); assert.equal(saved.projects[0].trackerProjectId, 'FIX');
  assert.deepEqual(loadConfig(path), next);
});

// The core tracker surface alone: no push feed, no claims, no Epics, and tickets without versions.
function bareTracker(full: Tracker, extra: Partial<Tracker> = {}): Tracker {
  const core = ['workspaces', 'project', 'projects', 'columns', 'labels', 'task', 'tasks', 'findTask', 'eligibleTask', 'relations', 'createTicket', 'updateTicket', 'addComment', 'addRelation'] as const;
  return { name: 'Bare', connect: async () => {}, close: async () => {}, ...Object.fromEntries(core.map(name => [name, (...args: unknown[]) => (full[name] as (...a: unknown[]) => unknown)(...args)])), ...extra } as Tracker;
}

test('a tracker without a push feed, claims or Epics runs the dispatch scenario to a started run', async t => {
  const f = dispatchFixture(t);
  const result = await cycle(f.c, f.store, { manual: true, model: 'sol', ticket: 'FIX-1' }, { runtime: f.t3, tracker: bareTracker(f.kanvil) });
  assert.equal(result.reason, 'dispatched');
  assert.equal(f.launches.length, 1);
});

test('without a push feed the service opens the tracker, subscribes to nothing and still dispatches', async t => {
  let opened = 0;
  const f = serviceFixture(t, { openTracker: () => { opened++; return bareTracker(f.kanvil); } });
  const result = await f.internal.pass({ manual: true, model: 'sol', ticket: 'FIX-1' }, 'timer', 0);
  assert.equal(result.reason, 'dispatched');
  assert.equal(opened, 1); assert.equal(f.launches.length, 1);
});

test('without claims, resetting a dismissed run writes the ready status with no expected version', async t => {
  const f = dispatchFixture(t), writes: unknown[][] = [];
  // A workflow can require an owner without the tracker offering a claim to recover; the field alone is not a claim API.
  const tracker = bareTracker(f.kanvil, {
    columns: async () => [{ slug: 'todo', name: 'todo', isFinal: false, position: 0 }],
    task: async (id: string) => ({ ...f.tasks.find(task => task.id === id)!, claimRequired: true }),
    updateTicket: async (...args: unknown[]) => { writes.push(args); f.tasks[0].status = 'todo'; return {}; },
  });
  assert.equal((await cycle(f.c, f.store, { manual: true, model: 'sol', ticket: 'FIX-1' }, { runtime: f.t3, tracker: bareTracker(f.kanvil) })).reason, 'dispatched');
  const job = f.store.jobs().find(j => j.taskId === 'root')!;
  f.tasks[0].status = 'in_progress';
  t.mock.method(f.t3, 'threadMissing', async () => true);
  const outcome = await dismissDeletedJob(f.c, f.store, f.t3, async () => tracker, job.id, true);
  assert.deepEqual('ticket' in outcome && outcome.ticket, { key: 'FIX-1', status: 'todo', changed: true });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(0, 4), ['FIX', 'root', undefined, { status: 'todo' }]);
});

test('without Epics, holding Epic members until their Epic starts holds nothing and an Epic start finds none', async t => {
  const f = dispatchFixture(t);
  f.c.holdEpicTicketsUntilStarted = true; writeFileSync(process.env.FORGE_CONFIG!, JSON.stringify(f.c));
  const tracker = bareTracker(f.kanvil);
  assert.equal((await cycle(f.c, f.store, { manual: true, model: 'sol', epic: 'epic' }, { runtime: f.t3, tracker })).reason, 'epic-not-found');
  const result = await cycle(f.c, f.store, {}, { runtime: f.t3, tracker });
  assert.equal(result.reason, 'dispatched');
  assert.equal(f.launches.length, 1);
});

function eventFeed(start: (controller: ReadableStreamDefaultController<Uint8Array>) => void) {
  return new Response(new ReadableStream<Uint8Array>({ start }), { headers: { 'content-type': 'text/event-stream' } });
}
const checkpoint = new TextEncoder().encode('event: checkpoint\nid: 5\ndata: {"cursor":"5"}\n\n');

for (const source of ['ticket', 'eligibility', 'snapshot']) test(`Kanvil ${source} read ahead of its update keeps the snapshot and eligibility current`, async t => {
  let version = 1, feed!: ReadableStreamDefaultController<Uint8Array>;
  const changed = Promise.withResolvers<void>();
  const { client } = fixture(t, url => {
    const row = { ticket: ticket({ version }), readiness: { ready: true, reasons: [] } };
    if (url.pathname.endsWith('/checkpoint')) return json({ cursor: '5' });
    if (url.pathname.endsWith('/events')) return eventFeed(c => { feed = c; c.enqueue(checkpoint); });
    if (url.pathname.endsWith('/snapshot')) return json(snapshot([row.ticket]));
    if (url.pathname.endsWith('/tickets/ticket')) return json(row);
    if (url.pathname.endsWith('/projects/other')) return json({ ...snapshot().project, id: 'other' });
    const dependent = {
      ticket: ticket({ projectId: 'other', id: 'dependent' }),
      readiness: { ready: version === 2, reasons: version === 1 ? [{ code: 'blocked', message: 'Blocked', ticketId: 'ticket' }] : [] },
    };
    if (url.pathname.endsWith('/other/eligibility')) return json({ items: [dependent], total: 1 });
    if (url.pathname.endsWith('/tickets/dependent')) return json(dependent);
    if (url.pathname.endsWith('/eligibility')) return json({ items: [row], total: 1 });
    throw new Error(url.pathname);
  });
  void client.subscribe(event => { if (event?.type === 'ticket.updated') changed.resolve(); }, new AbortController().signal);
  await until(() => client.synchronized);
  const dependent = async () => (await client.tasks('other', ['todo']))[0];
  if (source !== 'snapshot') await client.tasks('project');
  if (source !== 'eligibility') await client.tasks('project', ['todo']);
  const blocked = source === 'ticket' ? await dependent() : undefined;
  if (blocked) assert.equal(blocked.readiness?.ready, false);
  const before = client.revision;
  version = 2;
  if (source === 'ticket') await client.task('ticket', 'project');
  else await client.tasks('project', source === 'eligibility' ? ['todo'] : undefined);
  feed.enqueue(new TextEncoder().encode('event: change\nid: 6\ndata: {"id":"6","projectId":"project","ticketId":"ticket","type":"ticket.updated","data":{"version":2}}\n\n'));
  await changed.promise;
  if (source === 'ticket') assert.equal(client.cachedTickets('project')?.[0].version, 2);
  assert.equal((await client.tasks('project'))[0].version, 2);
  assert.equal((await client.tasks('project', ['todo']))[0].version, 2);
  if (blocked) {
    assert.equal((await client.eligibleTask(blocked)).readiness?.ready, true, 'a chain must drop the cached blocker verdict');
    assert.equal((await dependent()).readiness?.ready, true);
  }
  assert.ok(client.revision > before);
});

async function projectFeeds(t: test.TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const feeds: ReadableStreamDefaultController<Uint8Array>[] = [];
  const { client } = fixture(t, url => {
    if (url.pathname.endsWith('/checkpoint')) return json({ cursor: '5' });
    return eventFeed(c => { if (url.searchParams.has('projectId')) feeds.push(c); else c.enqueue(checkpoint); });
  }, true);
  void client.subscribe(() => {}, new AbortController().signal);
  await until(() => client.synchronized);
  return { feeds, client };
}

for (const initial of ['disconnect', 'initial failure']) test(`project stream waits for a new checkpoint after ${initial}`, async t => {
  const { feeds, client } = await projectFeeds(t);
  const first = client.ensureProjectStream('project');
  await until(() => feeds.length === 1);
  if (initial === 'disconnect') {
    feeds[0].enqueue(checkpoint);
    await first;
    feeds[0].close();
    await until(() => !client.projectSynchronized('project'));
  } else {
    feeds[0].close();
    await assert.rejects(first, /not synchronized/);
  }
  const next = client.ensureProjectStream('project').then(() => client.projectSynchronized('project'), error => error);
  t.mock.timers.tick(1000);
  await until(() => feeds.length === 2);
  feeds[1].enqueue(checkpoint);
  assert.equal(await next, true, 'the next caller waits for the replacement feed');
});

test('project stream waits have independent timeout and cancellation', async t => {
  const { feeds, client } = await projectFeeds(t);
  const first = client.ensureProjectStream('project');
  await until(() => feeds.length === 1);
  t.mock.timers.tick(1000);
  const next = client.ensureProjectStream('project').then(() => client.projectSynchronized('project'), error => error);
  const context = new ReadContext();
  const cancelled = context.run(() => client.ensureProjectStream('project'));
  context.stopBackground();
  await assert.rejects(cancelled, /Scheduler stopping/);
  t.mock.timers.tick(29_000);
  await assert.rejects(first, /unavailable/);
  feeds[0].enqueue(checkpoint);
  assert.equal(await next, true, 'one timeout must not reject the later caller');
});
