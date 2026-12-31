import { createServer as createHttpServer } from "node:http";
import { controlPath, serveControl, type ControlCommand } from "../src/control.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webListener } from "./web-listener.ts";
import { createFactoryWeb, webConfigSchema } from "../src/web.ts";
import { dispatchFixture } from "./dispatch-fixture.ts";
import { matchesRunFilters } from "../web/lib/format.js";
import { randomUUID } from 'node:crypto';
import { savedOperations, saveOperation, type Operation } from '../src/operations.ts';
import { Store } from "../src/store.ts";

async function pairSession(url: string, secret: string) {
  const headers = { Origin: url, "Content-Type": "application/json" };
  const pair = await (await fetch(`${url}/api/pair`, { method: "POST", headers: { ...headers, Authorization: `Bearer ${secret}` } })).json();
  const code = new URLSearchParams(new URL(pair.url).hash.slice(1)).get("pair");
  const signed = await fetch(`${url}/api/session`, { method: "POST", headers, body: JSON.stringify({ code }) });
  return { ...headers, Cookie: signed.headers.get("set-cookie")!.split(";")[0] };
}

test('warm operation recovery skips settled payloads and notices replacement and legacy writes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-index-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ids = Array.from({ length: 50 }, () => randomUUID());
  const op = (id: string, state: Operation['state']): Operation => ({ id, state, input: {}, createdAt: '2026-01-01T00:00:00Z' });
  for (const id of ids) saveOperation(dir, op(id, 'done'));
  const open = () => createFactoryWeb({ config: webConfigSchema.parse({}), dataDir: dir, secret: 'f'.repeat(64), readState: () => ({}) });
  open().close();
  const file = (id: string) => join(dir, 'web-requests', id + '.json');
  saveOperation(dir, op(ids[0], 'running'));
  const legacy = randomUUID();
  writeFileSync(file(legacy), JSON.stringify(op(legacy, 'running')));
  const reads = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    open().close();
    const history = new Set(ids.slice(1).map(file));
    assert.equal(reads.mock.calls.filter(c => history.has(String(c.arguments[0]))).length, 0, 'no settled operation payloads on restart');
    for (const id of [ids[0], legacy]) assert.equal(JSON.parse(fs.readFileSync(file(id), 'utf8')).state, 'uncertain');
    assert.equal(JSON.parse(fs.readFileSync(file(ids[1]), 'utf8')).state, 'done');
    assert.throws(() => saveOperation(dir, op(ids[1], 'running'), true), { code: 'EEXIST' });
    writeFileSync(join(dir, 'web-requests', '.settled-v1'), '{');
    open().close();
    assert.equal(JSON.parse(fs.readFileSync(file(ids[1]), 'utf8')).state, 'done', 'rebuilding cannot overwrite a settled response');
  } finally { reads.mock.restore(); syncBuiltinESMExports(); }
});

test('web restart preserves scheduler-owned queued, checking, expired and uncertain operations without replay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-operation-reload-')), secret = 'f'.repeat(64), { listener, port, url } = await webListener();
  const input = { ticket: 'APP-1', model: 'auto', overrideLimits: true };
  const operations: Operation[] = ['queued', 'checking', 'expired', 'uncertain'].map(phase => ({ id: randomUUID(), input, command: { manual: true, ticket: 'APP-1' }, createdAt: new Date().toISOString(),
    state: phase === 'expired' ? 'done' : phase === 'uncertain' ? 'uncertain' : 'running',
    progress: { phase: phase === 'queued' ? 'queued' : phase === 'checking' ? 'checking' : 'launching', stage: 'kanvil.ticket', acceptedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60_000).toISOString() },
    ...phase === 'expired' ? { result: { code: 1, data: { reason: 'manual-deadline-exceeded', notLaunched: true } } } : phase === 'uncertain' ? { result: { code: 1, data: { uncertain: true, jobId: 'existing-job', threadId: 'existing-thread' } } } : {},
  }));
  operations.forEach(operation => saveOperation(dir, operation));
  let sends = 0;
  const server = createFactoryWeb({ config: webConfigSchema.parse({ publicOrigin: url, port }), secret, dataDir: dir, readState: () => ({}), run: async (_args, dispatch) => {
    sends++;
    const id = (dispatch as { requestId: string }).requestId;
    saveOperation(dir, { ...operations[1], id });
    return { code: 1, data: { uncertain: true, message: 'The scheduler stopped answering after taking the request.' } };
  } });
  await new Promise<void>(resolve => server.listen(listener, resolve));
  try {
    const headers = await pairSession(url, secret);
    for (const operation of operations) {
      assert.deepEqual(await (await fetch(`${url}/api/operations/${operation.id}`, { headers })).json(), operation);
      assert.deepEqual(await (await fetch(`${url}/api/dispatch`, { method: 'POST', headers: { ...headers, 'Idempotency-Key': operation.id }, body: JSON.stringify(input) })).json(), operation);
    }
    assert.equal(sends, 0, 'reload and duplicate submissions only read existing outcomes');
    const confirmed = { ...operations[3], state: 'done' as const, result: { code: 0, data: { reason: 'dispatched', jobId: 'existing-job', threadId: 'existing-thread' } } };
    saveOperation(dir, confirmed);
    assert.deepEqual(await (await fetch(`${url}/api/operations/${confirmed.id}`, { headers })).json(), confirmed, 'reconciliation becomes visible without another dispatch');
    const lostId = randomUUID();
    await fetch(`${url}/api/dispatch`, { method: 'POST', headers: { ...headers, 'Idempotency-Key': lostId }, body: JSON.stringify(input) });
    const lost = await (await fetch(`${url}/api/operations/${lostId}`, { headers })).json();
    assert.equal(lost.state, 'uncertain', 'a lost accepted control response must not leave an indefinite spinner');
    assert.equal(lost.result.data.uncertain, true); assert.equal(lost.progress.stage, 'kanvil.ticket');
    assert.equal(sends, 1);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
});

async function readFrames(url: string, headers: HeadersInit, signal?: AbortSignal) {
  const response = await fetch(url, { headers, signal });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  let buffered = "";
  return async () => {
    while (!buffered.includes("\n\n")) {
      const chunk = await reader.read();
      assert(!chunk.done, "stream closed before the next frame");
      buffered += decoder.decode(chunk.value, { stream: true });
    }
    const end = buffered.indexOf("\n\n"), { now, ...data } = JSON.parse(buffered.slice(0, end).split("data: ")[1]);
    buffered = buffered.slice(end + 2);
    return data;
  };
}

// A real CLI process covers main.ts composition, which injected createFactoryWeb callbacks bypass.
async function webCli(f: ReturnType<typeof dispatchFixture>, check: (url: string, headers: Awaited<ReturnType<typeof pairSession>>, pair: () => ReturnType<typeof pairSession>) => Promise<void>) {
  const secret = "c".repeat(64);
  const envFile = join(f.dir, ".env"); writeFileSync(envFile, "");
  const child = spawn(process.execPath, [new URL("./web-listener.ts", import.meta.url).pathname, "web"], { env: { ...process.env, FORGE_ENV: envFile, FORGE_AUTH_MODE: "pairing", FORGE_WEB_HOST: "127.0.0.1", FORGE_WEB_SESSION_SECRET: secret }, stdio: ["ignore", "pipe", "pipe"] });
  let errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  f.beforeClose.push(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await once(child, "exit"); }
  });
  const url = await new Promise<string>((resolve, reject) => {
    let output = "";
    child.stdout.on("data", chunk => {
      output += chunk;
      const ready = output.match(/Forge web controls listening on (127\.0\.0\.1:\d+)\r?\n/);
      if (ready) resolve(`http://${ready[1]}`);
    });
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`Web CLI exited ${code}: ${errors}`)));
  });
  const pair = () => pairSession(url, secret);
  await check(url, await pair(), pair);
}

test("Epic pins reach another paired device and survive stale browser imports", { timeout: 10000 }, async t => {
  const f = dispatchFixture(t);
  await webCli(f, async (url, desktop, pair) => {
    const phone = await pair(), stop = new AbortController();
    const change = (headers: HeadersInit, input: object) => fetch(url + "/api/epic-pins", { method: "POST", headers, body: JSON.stringify(input) });
    try {
      const next = await readFrames(url + "/api/events?with=", phone, stop.signal);
      assert.deepEqual((await next()).status.pinnedEpics, []);
      assert.equal((await change(desktop, { id: "e1", pinned: "false" })).status, 400);
      assert.equal((await change(desktop, { id: "e1", pinned: true })).status, 200);
      assert.deepEqual(await next(), { delta: true, status: { pinnedEpics: ["e1"] } });
      assert.equal((await change(phone, { id: "e2", pinned: true })).status, 200);
      assert.deepEqual(f.store.pinnedEpics().sort(), ["e1", "e2"], "both changes reached the shared database");
      assert.equal((await change(desktop, { id: "e1", pinned: false })).status, 200);
      assert.equal((await change(phone, { import: ["e1", "e3"] })).status, 200);
      const state = await (await fetch(url + "/api/state?with=", { headers: await pair() })).json();
      assert.deepEqual(state.status.pinnedEpics.sort(), ["e2", "e3"]);
    } finally { stop.abort(); }
  });
});

test("the web CLI draws every project's icon when T3 cannot be read", { timeout: 10000 }, async t => {
  await webCli(dispatchFixture(t), async (url, headers) => {
    const icon = await fetch(`${url}/api/projects/FIX/icon`, { headers });
    assert.equal(icon.headers.get("content-type"), "image/svg+xml");
    assert.match(await icon.text(), /^<svg /);
  });
});

test('core Queue counts follow visible rows and cached updates without sending heavy sections', async t => {
  const f = dispatchFixture(t), { store } = f;
  const at = '2026-01-01', epic = { id: 'e', title: 'Launch' };
  const ticket = (number: number, epicId?: string) => ({
    id: String(number), key: `FIX-${number}`, number, projectId: 'FIX', title: 'Report', status: 'todo', priority: 'high',
    labels: ['from-user-report'], automationReady: true, createdAt: at, epicId,
  });
  const member = ticket(2, epic.id);
  store.set('upNext', JSON.stringify({ tickets: [ticket(1), member], manual: { tickets: [ticket(3)] } }));
  store.set('epics', JSON.stringify([{ ...epic, restrictedCount: 0, tickets: [] }]));
  store.savePlan({ id: 'plan', state: 'active', createdAt: at, epic, tickets: [], model: 'auto', overrideLimits: [] });
  for (const row of [ticket(1), member]) store.saveSessionTicket({ ...row, taskId: row.id, firstSeenAt: at, refreshedAt: at,
    sources: [{ threadId: 'thread', messageId: 'message', projectId: 'FIX', title: 'Work', at }] });
  await webCli(f, async (url, headers) => {
    const core = async () => (await (await fetch(`${url}/api/state?with=`, { headers })).json()).status;
    const status = await core();
    assert.deepEqual(status.queueCounts, { next: 2, epics: 1, sessions: 1, reports: 2, inbox: 0, ready: 3, held: 0 });
    assert.equal(status.sessionTickets.total, 2);
    assert.equal(status.upNext, undefined);
    assert.equal(status.epics, undefined);
    store.set('upNext', JSON.stringify({ tickets: [member] }));
    assert.deepEqual((await core()).queueCounts, { ...status.queueCounts, next: 0, reports: 0, ready: 1 });
  });
});

test('ticket dispatch checks the live key revision without building unrelated status sections', async t => {
  const f = dispatchFixture(t);
  await webCli(f, async (url, headers) => {
    f.store.set('ticketKeyRevision', 'restored');
    f.store.set('triageStreams', 'invalid snapshot');
    const response = await fetch(url + '/api/dispatch', {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': randomUUID() }, body: JSON.stringify({ ticket: 'FIX-1', ticketKeyRevision: 'old' }),
    });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).result.data.reason, 'ticket-keys-changed');
  });
});

test('web owner commands reach the scheduler without the server working directory', async t => {
  const f = dispatchFixture(t), seen: ControlCommand[] = [];
  const received = Promise.withResolvers<void>();
  const server = serveControl(f.c.stateDir, async command => {
    seen.push(command);
    if (command.type === 'dispatch') received.resolve();
    return { code: 0, data: { ok: true } };
  });
  f.beforeClose.push(() => { server.close(); });
  await once(server, 'listening');
  await webCli(f, async (url, headers) => {
    const post = (path: string, input: object) => fetch(url + path, { method: 'POST', headers: { ...headers, 'Idempotency-Key': randomUUID() }, body: JSON.stringify(input) });
    assert.equal((await post('/api/plans/p1/overrides', { overrideLimits: true })).status, 200);
    assert.equal((await post('/api/plans/p1/provider', { provider: 'codex' })).status, 200);
    assert.equal((await post('/api/dispatch', { ticket: 'FIX-1' })).status, 202);
    await received.promise;
    assert.deepEqual(seen.map(command => command.type), ['plan-override', 'plan-provider', 'dispatch']);
    assert.ok(seen.every(command => !('callerCwd' in command)));
  });
});

test('web owner can change plan settings without a scheduler or a known run directory', async t => {
  const f = dispatchFixture(t);
  await f.run();
  f.store.savePlan({ id: 'p1', state: 'active', epic: { id: 'e1', title: 'Example' }, tickets: [], model: 'auto', overrideLimits: [], createdAt: '2026-01-01T00:00:00Z' });
  await webCli(f, async (url, headers) => {
    const change = (field: string, body: object) => fetch(`${url}/api/plans/p1/${field}`, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal((await change('overrides', { overrideLimits: ['idle'] })).status, 200);
    assert.equal((await change('provider', { provider: 'codex' })).status, 200);
    assert.deepEqual(f.store.plan('p1')?.overrideLimits, ['idle']);
    assert.equal(f.store.plan('p1')?.provider, 'codex');
  });
});

test("the web CLI exposes filterable snapshot metadata through state, history and reports", { timeout: 10000 }, async t => {
  const f = dispatchFixture(t);
  const job = { id: "metadata", kind: "ticket" as const, projectId: "FIX", taskId: "root", ticketKey: "FIX-1", threadId: "thread", messageId: "message", createdAt: new Date().toISOString(), state: "running" as const, reason: "Fixture", lastPersonalActivity: null, reportPath: join(f.dir, "report.json"), command: null, prUrls: [], completedAt: null, labels: ["bug", "web"], priority: "urgent", difficulty: "med" as const };
  f.store.save(job);
  const archived = { ...job, id: 'archived-run', historyOnly: true, state: 'waiting', createdAt: '2025-01-01T00:00:00Z', ticketKey: 'FIX-OLD' };
  f.store.db.exec('CREATE TABLE IF NOT EXISTS job_history(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  f.store.db.prepare('INSERT INTO job_history VALUES(?,?)').run(archived.id, JSON.stringify(archived));
  // Change times either side of the cursor: a live run settled after it completed, and an archived run that completed later than it started.
  f.store.save({ ...job, id: 'settled', taskId: 'settled-task', state: 'dismissed', createdAt: '2025-02-01T00:00:00.000Z', completedAt: '2025-02-02T00:00:00.000Z', dismissedAt: '2025-03-01T00:00:00.000Z' });
  f.store.save({ ...job, id: 'finished', taskId: 'finished-task', state: 'complete', createdAt: '2025-01-20T00:00:00.000Z', completedAt: '2025-02-03T00:00:00.000Z' });
  const archivedLate = { ...archived, id: 'archived-late', state: 'complete', createdAt: '2025-01-02T00:00:00Z', completedAt: '2025-02-10T00:00:00Z' };
  f.store.db.prepare('INSERT INTO job_history VALUES(?,?)').run(archivedLate.id, JSON.stringify(archivedLate));
  await webCli(f, async (url, headers) => {
    const state = await (await fetch(`${url}/api/state`, { headers })).json();
    const history = await (await fetch(`${url}/api/history`, { headers })).json();
    const report = await (await fetch(`${url}/api/jobs/metadata/report`, { headers })).json();
    assert.equal(history.length, 5, 'the actual Runs API must retain the archived backend history');
    const scoped = (query: string) => fetch(`${url}/api/history?taskId=${query}`, { headers });
    assert.deepEqual(await (await scoped('root')).json(), history.filter((row: any) => row.taskId === 'root'), 'limit live and archived runs to this ticket');
    assert.deepEqual(await (await scoped('settled-task')).json(), history.filter((row: any) => row.id === 'settled'));
    assert.equal((await scoped('root&after=' + encodeURIComponent(job.createdAt))).status, 400);
    assert.equal((await scoped('')).status, 400);
    const target = { id: 'root', key: 'FIX-1', title: 'Early plan', projectId: 'FIX', status: 'todo', priority: 'none',
      createdAt: job.createdAt, runnable: true, blockedBy: [], done: false };
    const plan = { id: 'early', state: 'cancelled' as const, tickets: [], model: 'auto', overrideLimits: [], createdAt: job.createdAt, target };
    f.store.savePlan(plan);
    f.store.savePlan({ ...plan, id: 'late', target: { ...target, title: 'Late plan' } });
    const current = async () => (await (await fetch(`${url}/api/state`, { headers })).json()).status.jobs[0].title;
    assert.equal(await current(), 'Late plan', 'another writer supplied a missing title');
    f.store.set('planOrder', JSON.stringify(['late', 'early']));
    const reordered = await (await fetch(`${url}/api/history`, { headers })).json();
    assert.equal(reordered.find((j: any) => j.id === job.id).title, 'Early plan');
    assert.equal(await current(), 'Early plan');
    const since = async (after: string) => fetch(`${url}/api/history?after=${encodeURIComponent(after)}`, { headers });
    const delta = await (await since('2025-02-05T00:00:00Z')).json();
    assert.deepEqual(delta.jobs?.map((row: any) => row.id).sort(), ['archived-late', 'metadata', 'settled'], 'only jobs whose latest change is after the cursor, from both tables');
    assert.equal(delta.cursor, job.createdAt, 'the newest change the delta covers');
    assert.deepEqual(delta.jobs.find((row: any) => row.id === 'settled'), history.find((row: any) => row.id === 'settled'), 'delta rows have the full read\'s fields');
    assert.deepEqual(await (await since(job.createdAt)).json(), { jobs: [reordered.find((row: any) => row.id === job.id)], cursor: job.createdAt }, 'the API repeats the boundary row with its full projection');
    assert.equal((await since('yesterday')).status, 400);
    assert.equal(history.find((row: any) => row.id === archived.id)?.historyOnly, true);
    const archivedReport = await (await fetch(`${url}/api/jobs/${archived.id}/report`, { headers })).json();
    assert.equal(archivedReport.job.historyOnly, true, 'historical report routes remain readable and read-only');
    for (const row of [state.status.jobs[0], history[0], report.job]) {
      assert.equal(matchesRunFilters(row, { tags: ["bug", "web"], tagMode: "and", priorities: ["urgent"] }), true, "actual API runs must match tag and priority filters");
      assert.deepEqual(row.labels, job.labels);
      assert.equal(row.priority, job.priority);
    }
  });
});

// The web app's live data paths: the event stream, run history, run reports, and stop requests.
test("state is pushed over the event stream whenever the factory writes, and runs expose history, reports, and stop", async t => {
  const dir = mkdtempSync(join(tmpdir(), "factory-web-live-"));
  const secret = "b".repeat(64);
  const { listener, port, url } = await webListener();
  let version = 0;
  let jobs: { id: string }[] = [];
  const stopped: string[] = [];
  // The web process's own Store connection, and the scheduler's.
  const store = new Store(dir), scheduler = new Store(dir), checks = t.mock.method(store, "dataVersion");
  t.after(() => { store.close(); scheduler.close(); });
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const unwatched = Promise.withResolvers<void>(), reclosed = Promise.withResolvers<void>();
  let closes = 0;
  const server = createFactoryWeb({
    config: webConfigSchema.parse({ publicOrigin: url, host: "127.0.0.1", port }),
    secret,
    dataDir: dir,
    readState: () => ({ config: { enabled: true }, status: { jobs, journal: [{ id: 1, text: "hello" }, ...store.events()] }, now: new Date().toISOString(), version }),
    history: () => [{ id: "a1", state: "complete" }],
    report: (id) => (id === "a1" ? { job: { id }, events: [], report: { status: "complete", reason: "done" } } : undefined),
    watch: (fn) => { const stop = store.watch(fn); return () => { stop(); (++closes === 1 ? unwatched : reclosed).resolve(); }; },
    run: async (args) => { stopped.push(args.join(" ")); return { code: 0, data: args[0] === "sources" ? { runtime: [], tracker: { name: "Kanvil", projects: [], columns: {}, labels: [] } } : { ok: true } }; },
  });
  await new Promise<void>((resolve) => server.listen(listener, resolve));
  try {
    const auth = await pairSession(url, secret);

    assert.equal((await fetch(`${url}/api/events`)).status, 401, "the stream needs a session");
    scheduler.set("idle-write", "1");
    t.mock.timers.tick(5000);
    assert.equal(checks.mock.callCount(), 0, "nothing polls the Store while no page is subscribed");
    const stream = await fetch(`${url}/api/events`, { headers: auth });
    assert.equal(stream.headers.get("content-type"), "text/event-stream");
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    const read = async () => {
      while (!buffered.includes("\n\n")) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false, 'the stream should stay open for a complete frame');
        buffered += decoder.decode(chunk.value, { stream: true });
      }
      const end = buffered.indexOf("\n\n"), frame = buffered.slice(0, end);
      buffered = buffered.slice(end + 2);
      return frame;
    };
    const first = await read();
    assert.match(first, /^event: state\ndata: \{"config"/, "the first message carries the current state");
    assert.match(first, /"journal":\[\{"id":1/);
    scheduler.set("irrelevant", "written");
    t.mock.timers.tick(1000);
    t.mock.timers.tick(150);
    jobs = [{ id: "running" }];
    scheduler.set("fixture", "written"); // the scheduler writes through its own connection
    t.mock.timers.tick(1000);
    t.mock.timers.tick(150);
    const second = await read();
    store.record("pr.watch_wake", "CI finished", {}, "milestone"); // Same connection as the SSE watcher.
    t.mock.timers.tick(1000);
    t.mock.timers.tick(150);
    assert.match(await read(), /"text":"CI finished"/);
    await reader.cancel();
    await unwatched.promise;
    const { now, ...delta } = JSON.parse(second.split("data: ")[1]);
    assert.ok(Number.isFinite(Date.parse(now)));
    assert.deepEqual(delta, { delta: true, status: { jobs } });
    const reconnected = await fetch(`${url}/api/events`, { headers: auth });
    const nextReader = reconnected.body!.getReader();
    const snapshot = new TextDecoder().decode((await nextReader.read()).value);
    await nextReader.cancel();
    assert.deepEqual(JSON.parse(snapshot.split("data: ")[1]).status, { jobs, journal: [{ id: 1, text: "hello" }, ...store.events()] });
    await reclosed.promise; // the last page closing stops the watch
    const after = checks.mock.callCount();
    t.mock.timers.tick(5000);
    assert.equal(checks.mock.callCount(), after, "nothing polls after the last page closes");

    assert.deepEqual(await (await fetch(`${url}/api/history`, { headers: auth })).json(), [{ id: "a1", state: "complete" }]);
    assert.equal((await (await fetch(`${url}/api/jobs/a1/report`, { headers: auth })).json()).report.reason, "done");
    assert.equal((await fetch(`${url}/api/jobs/missing/report`, { headers: auth })).status, 404);
    assert.equal((await fetch(`${url}/api/jobs/a1/stop`, { method: "POST", headers: auth })).status, 200);
    assert.equal((await fetch(`${url}/api/session-tickets/task-1/dismiss`, { method: "POST", headers: auth })).status, 200);
    assert.equal((await fetch(`${url}/api/session-tickets/task-1/dismiss`, { headers: auth })).status, 404, "dismissal is a POST");
    assert.deepEqual((await (await fetch(`${url}/api/sources`, { headers: auth })).json()).tracker.labels, []);
    assert.equal((await fetch(`${url}/api/cowtail/test`, { method: "POST", headers: { Origin: url } })).status, 401, "a test notification needs a session");
    assert.deepEqual(await (await fetch(`${url}/api/cowtail/test`, { method: "POST", headers: auth })).json(), { ok: true });
    assert.deepEqual(stopped, ["job-stop a1", "session-dismiss task-1", "sources", "cowtail-test"], "stop, dismissal, the catalogs and the test notification go through the CLI");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("Epic CLI reads directly even while an older scheduler socket is running", { timeout: 10000 }, async t => {
  const f = dispatchFixture(t), controls: unknown[] = [], reads: string[] = [];
  // Inspect the wire before a newer serveControl could translate the compatibility envelope.
  const control = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    controls.push(JSON.parse(body));
    res.end(JSON.stringify({ code: 1, data: { message: "Unsupported old scheduler command" } }));
  }).listen(controlPath(f.c.stateDir));
  await new Promise<void>(resolve => control.once("listening", resolve));
  const tracker = createHttpServer((req, res) => {
    const path = new URL(req.url!, "http://fixture.invalid").pathname;
    reads.push(path);
    const epicPath = `/api/v1/workspaces/${f.c.tracker.workspaceId}/epics/e1`;
    res.writeHead(path === epicPath || path === `${epicPath}/comments` ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(path === epicPath ? { id: "e1", workspaceId: f.c.tracker.workspaceId, title: "CLI Epic", description: "Upgrade-safe read", archived: false } : path === `${epicPath}/comments` ? { items: [], total: 0 } : { error: { code: "not_found" } }));
  });
  await new Promise<void>(resolve => tracker.listen(0, "127.0.0.1", resolve));
  const address = tracker.address(); assert(address && typeof address === "object");
  f.c.tracker.url = `http://127.0.0.1:${address.port}`;
  const configFile = join(f.dir, "epic-config.jsonc"), envFile = join(f.dir, "epic.env");
  writeFileSync(configFile, JSON.stringify(f.c)); writeFileSync(envFile, "");
  const child = spawn(process.execPath, [new URL("../src/main.ts", import.meta.url).pathname, "epic", "e1"], { env: { ...process.env, FORGE_CONFIG: configFile, FORGE_ENV: envFile, KANVIL_API_KEY: "fixture-secret" }, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { child.kill(); });
  let output = "", errors = "";
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { errors += chunk; });
  try {
    const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
    assert.equal(code, 0, errors || output);
    const detail = JSON.parse(output);
    assert.equal(detail.title, "CLI Epic"); assert.equal(detail.status, "todo"); assert.deepEqual(detail.comments, []);
    assert.deepEqual(controls, [{ type: "health", epic: "e1" }], "older schedulers must see a harmless health request, never an unknown command");
    assert.equal(reads.length, 2, "the CLI uses the direct record and discussion reads");
  } finally { child.kill(); await new Promise<void>(resolve => tracker.close(() => resolve())); await new Promise<void>(resolve => control.close(() => resolve())); }
});

// Epics, Up next and session-ticket rows go only to a page that asked for them; the rest of the status always goes.
test("each stream carries only the heavy sections it asked for, from one shared publish", async t => {
  const dir = mkdtempSync(join(tmpdir(), "factory-web-sections-")), secret = "d".repeat(64), { listener, port, url } = await webListener();
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let status: Record<string, unknown> = { jobs: [], epics: [{ id: "e1" }], upNext: { tickets: [{ id: "t1" }], held: [] }, sessionTickets: { at: "a1", error: null, rows: [{ taskId: "s1" }] } };
  let wake = () => {};
  const server = createFactoryWeb({ config: webConfigSchema.parse({ publicOrigin: url, host: "127.0.0.1", port }), secret, dataDir: dir,
    readState: () => ({ config: { enabled: true }, status, now: new Date().toISOString(), version: "v1" }), watch: fn => { wake = fn; return () => {}; } });
  await new Promise<void>(resolve => server.listen(listener, resolve));
  try {
    const auth = await pairSession(url, secret);
    const open = (query: string) => readFrames(url + "/api/events" + query, auth);
    const publish = (next: Record<string, unknown>) => { status = { ...status, ...next }; wake(); t.mock.timers.tick(150); };
    const base = await open(""), all = await open("?with=epics,upNext,sessionTickets"), queue = await open("?with=upNext");
    const light = (total: number) => ({ at: "a1", error: null, total });
    assert.deepEqual(await base(), { config: { enabled: true }, status: { jobs: [], sessionTickets: light(1) }, version: "v1" });
    assert.deepEqual(await all(), { config: { enabled: true }, status, version: "v1" }, "a page that asks for every section gets today's first event");
    assert.deepEqual((await queue()).status, { jobs: [], upNext: status.upNext, sessionTickets: light(1) });

    publish({ epics: [{ id: "e2" }], upNext: { tickets: [], held: [] }, sessionTickets: { at: "a1", error: null, rows: [{ taskId: "s1" }, { taskId: "s2" }] } });
    assert.deepEqual(await base(), { delta: true, status: { sessionTickets: light(2) } });
    assert.deepEqual(await all(), { delta: true, status: { epics: status.epics, upNext: status.upNext, sessionTickets: status.sessionTickets } });
    assert.deepEqual(await queue(), { delta: true, status: { upNext: status.upNext, sessionTickets: light(2) } });

    // Rows that change without changing the count, and an Epic change, reach only the page that holds them.
    publish({ epics: [{ id: "e3" }], sessionTickets: { at: "a1", error: null, rows: [{ taskId: "s1" }, { taskId: "s3" }] } });
    assert.deepEqual(await all(), { delta: true, status: { epics: status.epics, sessionTickets: status.sessionTickets } });
    publish({ jobs: [{ id: "j1" }] });
    assert.deepEqual(await base(), { delta: true, status: { jobs: [{ id: "j1" }] } }, "the base page received nothing from the Epic-only publish");
    assert.deepEqual(await queue(), { delta: true, status: { jobs: [{ id: "j1" }] } });

    const read = (query: string) => fetch(`${url}/api/state${query}`, { headers: auth });
    assert.deepEqual((await (await read("?fields=upNext")).json()).status, { upNext: status.upNext });
    assert.equal((await read("?fields=jobs")).status, 400, "only on-demand sections can be named");
    assert.equal((await fetch(`${url}/api/events?with=bogus`, { headers: auth })).status, 400);
    assert.deepEqual((await (await read("?with=epics")).json()).status, { jobs: [{ id: "j1" }], epics: status.epics, sessionTickets: light(2) });
    assert.deepEqual((await (await read("")).json()).status, status, "no fields returns everything as before");
    const compact = await open("?with=sessionTickets&sessionMeta=1"), legacy = await open("?with=sessionTickets");
    for (const read of [compact, legacy]) assert.deepEqual((await read()).status.sessionTickets, status.sessionTickets);
    const tick = { ...(status.sessionTickets as object), at: "a2" };
    publish({ sessionTickets: tick });
    assert.deepEqual(await compact(), { delta: true, status: {}, sessionMeta: { at: "a2", error: null, total: 2 } });
    assert.deepEqual(await legacy(), { delta: true, status: { sessionTickets: tick } });
    publish({ sessionTickets: { ...tick, rows: [] } });
    assert.deepEqual((await compact()).status.sessionTickets.rows, []);
  } finally { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('operation recovery prunes old settled files and compacts the index while retaining unresolved and recent requests', t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-retention-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (id: string) => join(dir, 'web-requests', id + '.json');
  const now = Date.now();
  const save = (state: Operation['state'], age: number) => {
    const id = randomUUID(), at = new Date(now - age * 3_600_000);
    saveOperation(dir, { id, state, input: {}, createdAt: at.toISOString() });
    fs.utimesSync(file(id), at, at);
    return id;
  };
  const done = save('done', 23), recent = save('done', 1);
  savedOperations(dir, true);
  const failed = save('failed', 25), pending = save('uncertain', 25);
  t.mock.timers.enable({ apis: ['Date'], now: now + 2 * 3_600_000 });
  assert.deepEqual(savedOperations(dir, true).map(op => op.id), [pending]);
  assert.deepEqual([done, failed, recent, pending].map(id => fs.existsSync(file(id))), [false, false, true, true]);
  const index = JSON.parse(fs.readFileSync(join(dir, 'web-requests', '.settled-v1'), 'utf8'));
  assert.deepEqual(index.map(([name]: string[]) => name), [recent + '.json']);
});
