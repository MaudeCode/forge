import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import crypto, { randomUUID } from "node:crypto";
import { request as httpRequest, IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { createWebStream } from "../src/web-stream.ts";
import { createProjectIcons } from "../src/project-icons.ts";
import type { RuntimeProjectIcon } from "../src/runtime.ts";
import { createFactoryWeb, webConfigSchema } from "../src/web.ts";
import { TABS } from "../web/lib/router.js";
import { createTestConfig, setEnv } from "./test-env.ts";
import { serveControl, type ControlCommand } from "../src/control.ts";

test("native revisions count only delivered state and heartbeat repeats the last revision", t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const req = new IncomingMessage(new Socket()), res = new ServerResponse(req);
  req.headers["x-forge-native"] = "liveState";
  let status = { jobs: [] as string[], epics: [] as string[] };
  const stream = createWebStream({ readState: () => ({ status }) });
  const frames: string[] = [];
  t.mock.method(res, "write", (frame: string) => { frames.push(frame); return true; });
  t.after(() => { req.emit("close"); });
  stream.subscribe(req, res, new Set(), false);
  status = { ...status, epics: ["unrequested"] };
  stream.notify();
  t.mock.timers.tick(150);
  status = { ...status, jobs: ["first"] };
  stream.notify();
  t.mock.timers.tick(25_000);
  assert.deepEqual(frames.map(frame => frame.match(/^id: (\d+)$/m)?.[1]), ["1", "2", "2"]);
});

for (const failure of ["snapshot", "heartbeat", "response", "backpressure", "revocation"]) test(`event stream stops watching and sending after a ${failure} failure`, async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const req = new IncomingMessage(new Socket()), res = new ServerResponse(req);
  if (failure === "backpressure" || failure === "revocation") req.headers["x-forge-native"] = "liveState";
  let watching = false, writes = 0;
  const stream = createWebStream({
    readState: () => ({}),
    signedIn: async () => failure !== "revocation",
    watch: () => { watching = true; return () => { watching = false; }; },
  });
  t.mock.method(res, "write", (frame: string) => {
    writes++;
    if (failure === "snapshot" || frame.startsWith("event: heartbeat")) throw new Error("socket closed");
    return true;
  });
  stream.subscribe(req, res, new Set(), false);
  if (failure === "response") assert.doesNotThrow(() => res.emit("error", new Error("socket error")));
  if (failure === "backpressure") Object.defineProperty(res, "writableNeedDrain", { value: true });
  if (failure === "backpressure" || failure === "revocation") {
    const closed = Promise.withResolvers<void>();
    t.mock.method(res, "destroy", () => { closed.resolve(); return res; });
    t.mock.timers.tick(25_000);
    await closed.promise;
  }
  if (failure === "heartbeat") assert.doesNotThrow(() => t.mock.timers.tick(25_000));
  assert.equal(watching, false);
  t.mock.timers.tick(25_000);
  assert.equal(writes, failure === "heartbeat" ? 2 : 1);
});

// The control server over a scripted scheduler: `calls` records each command, and a dispatch stays running until `finish`.
async function webFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "factory-web-"));
  const secret = "a".repeat(64),
    config = webConfigSchema.parse({
      publicOrigin: "https://factory.example.test",
      host: "192.168.10.25",
    });
  const calls: { args: string[]; input: unknown }[] = [];
  const f = { queue: {} as object, streams: [] as object[], catalogs: new Map<string, object>(), settings: undefined as object | undefined, storage: {} as object, inspection: {} as object, ticket: {} as object, epic: {} as object, report: undefined as object | undefined, history: [] as object[], jobs: [] as object[], models: [] as object[], upNext: undefined as object | undefined, time: Date.now(), finish: (_value: any): void => {}, ticketKeyRevision: undefined as string | undefined, sessionTickets: undefined as object | undefined, icons: new Map<string, RuntimeProjectIcon>() };
  const server = createFactoryWeb({
    config,
    now: () => f.time,
    secret,
    dataDir: dir,
    cleanupInventory: () => f.storage,
    report: () => f.report,
    history: after => after === undefined ? f.history : { jobs: f.history, cursor: "2026-01-02T00:00:00Z" },
    ticketKeyRevision: () => f.ticketKeyRevision,
    readState: () => ({ config: f.settings ?? { enabled: false, projects: [{ key: "APP" }] }, status: { ...f.queue, streams: f.streams, jobs: f.jobs, models: f.models, upNext: f.upNext, sessionTickets: f.sessionTickets, ticketKeyRevision: f.ticketKeyRevision } }),
    projectIcon: createProjectIcons(() => [{ name: "Fixture <app>", trackerProjectId: "p/1", runtimeProjectId: "r1" }], async () => f.icons),
    threadLink: async (id) => `t3code://threads/environment/${encodeURIComponent(id)}`,
    run: async (args, input) => {
      calls.push({ args, input });
      if (args[0] === "cleanup") return { code: 0, data: f.inspection };
      if (f.catalogs.has(args[0])) return { code: 0, data: f.catalogs.get(args[0]) };
      if (args[0] === "dispatch")
        return new Promise((resolve) => {
          f.finish = resolve;
        });
      if (args[0] === "epic") return args[1] === "epic-404" ? { code: 1, data: { notFound: true } } : args[1] === "epic-500" ? { code: 1, data: { message: "Private diagnostics" } } : { code: 0, data: { id: args[1], title: "Fixture Epic", ...f.epic } };
      if (args[0] === "ticket") return args[1] === "APP-404" ? { code: 1, data: { notFound: true, message: "Ticket not found" } } : args[1] === "APP-500" ? { code: 1, data: { message: "Kanvil connection failed" } } : { code: 0, data: { id: "t8", key: args[1], title: "Fixture ticket", status: "todo", ...f.ticket } };
      return { code: 0, data: { ok: true } };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const headers = {
    Host: "factory.example.test",
    Origin: "https://factory.example.test",
    "Content-Type": "application/json",
  };
  const request = (path: string, options: RequestInit = {}) =>
    new Promise<Response>((resolve, reject) => {
      const req = httpRequest(
        url + path,
        {
          method: options.method ?? "GET",
          headers: {
            ...headers,
            ...(options.headers as Record<string, string>),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode,
                headers: Object.fromEntries(
                  Object.entries(res.headers)
                    .filter(([, value]) => value !== undefined)
                    .map(([key, value]) => [
                      key,
                      Array.isArray(value) ? value.join(",") : String(value),
                    ]),
                ),
              }),
            ),
          );
        },
      );
      req.on("error", reject);
      req.end(options.body as string | undefined);
    });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  const invalidPair = async (forwarded: string) => (await request("/api/session", {
    method: "POST", headers: { "X-Forwarded-For": forwarded }, body: '{"code":"invalid"}',
  })).status;
  return Object.assign(f, { calls, request, secret, dir, server, invalidPair });
}

async function signedIn(t: TestContext) {
  const f = await webFixture(t);
  const pair = await (await f.request("/api/pair", { method: "POST", headers: { Authorization: `Bearer ${f.secret}` } })).json();
  const code = new URLSearchParams(new URL(pair.url).hash.slice(1)).get("pair");
  const signed = await f.request("/api/session", { method: "POST", body: JSON.stringify({ code }) });
  return Object.assign(f, { cookie: signed.headers.get("set-cookie")!.split(";")[0] });
}

const native = JSON.parse(readFileSync(new URL("fixtures/native-screen-v1.json", import.meta.url), "utf8"));
async function nativeFixture(t: TestContext, preview: string | undefined) {
  setEnv(t, "FORGE_NATIVE_PREVIEW", preview);
  const f = await signedIn(t);
  f.jobs = structuredClone(native.jobs);
  const screen = (changes: object = {}, cookie = f.cookie, data = false) => f.request("/api/native/screen", {
    method: "POST", headers: { Cookie: cookie, ...(data ? { "X-Forge-Data": "1" } : {}) }, body: JSON.stringify({ ...native.request, ...changes }),
  });
  return { f, screen };
}

async function settingsFixture(t: TestContext, ...capabilities: string[]) {
  const { f, screen } = await nativeFixture(t, "shell/session,/settings");
  const config = createTestConfig(f.dir, f.dir);
  f.settings = config;
  const client = { route: "/settings", versions: [1], capabilities: ["controls", "settings.v1", ...capabilities] };
  const read = async (input: object = {}) => (await screen({ ...client, input })).json();
  const save = (input: object) => f.request("/api/config", {
    method: "POST", headers: { Cookie: f.cookie }, body: JSON.stringify({ native: { ...client, input } }),
  });
  return { f, config, read, save, screen };
}

test("native settings bind edits to the offered fields and original configuration", async t => {
  const { f, config, read, save, screen } = await settingsFixture(t);
  assert.equal((await (await screen({ route: "/settings" })).json()).presentation, "legacy");
  const page = await read();
  assert.equal(page.presentation, "native");
  assert.equal(page.tabs.length, 7);
  assert.ok(page.tabs.find((tab: { id: string }) => tab.id === "projects").paths.includes("/settings"), "Bare Settings must open Projects");
  for (const tab of page.tabs) assert.ok(tab.paths?.includes("/settings/" + tab.id), "Missing destination for " + tab.id);
  assert.ok(!JSON.stringify(page).includes(config.runtime.credentialFile));
  const edit = (values: object) => ({ base: page.base, edits: [{ values }] });
  const draft = edit({ "discovery.emptyCooldownHours": "48" });
  assert.equal((await read(draft)).changes, 1);
  assert.equal((await save(edit({ "runtime.credentialFile": "invalid" }))).status, 409);
  assert.equal(f.calls.filter(c => c.args[0] === "config-save").length, 0);
  assert.equal((await save(draft)).status, 200);
  assert.deepEqual(f.calls.at(-1)?.input, { base: config, config: { ...config, discovery: { ...config.discovery, emptyCooldownHours: 48 } } });
  config.idleMinutes++;
  assert.equal((await save(draft)).status, 409);
  assert.equal(f.calls.filter(c => c.args[0] === "config-save").length, 1);
});

test("native Sources confirms only the displayed due release while paused", async t => {
  const { f, config, read } = await settingsFixture(t, "sources.v1");
  config.upstream = { enabled: false, checkMinutes: 60, promptFile: "/review.md" };
  const watch = { repo: "up/app", name: "App", firstBase: "v1", prereleases: false };
  config.projects[0].upstreams = [watch];
  const row = { ...watch, pending: true, reviewing: false, reviewed: "v1", latest: "v2", reviewId: randomUUID() };
  f.queue = { upstreams: [row] };
  const offer = async () => (await read()).tabs.find((tab: any) => tab.id === "upstream")?.groups
    .flatMap((g: any) => g.menu).find((item: any) => item.intent === "reviewRelease");
  const action = await offer();
  assert.equal(action?.text, "Review now");
  const id = randomUUID();
  const post = (confirmation?: object) => f.request("/api/native/action", {
    method: "POST", headers: { Cookie: f.cookie, "Idempotency-Key": id },
    body: JSON.stringify({ intent: action.intent, route: "/settings", revision: action.revision,
      subjectId: action.subjectId, parameters: {}, confirmation }),
  });
  const prompt = await (await post()).json();
  assert.match(prompt.consequence, /up\/app.*v1.*v2/);
  const reviewId = row.reviewId;
  row.reviewId = randomUUID();
  assert.equal((await post(prompt.confirmation)).status, 409);
  assert.ok(!f.calls.some(c => c.args[0] === "dispatch"));
  row.reviewId = reviewId;
  assert.equal((await post(prompt.confirmation)).status, 202);
  assert.equal((await post(prompt.confirmation)).status, 200);
  assert.deepEqual(f.calls.filter(c => c.args[0] === "dispatch").map(c => c.input),
    [{ manual: true, requestId: id, model: "auto", upstream: watch.repo, reviewId, overrideLimits: true }]);
  f.finish({ code: 0, data: {} });
  row.pending = false;
  assert.equal(await offer(), undefined);
});

test("native Sources keeps session origin and watch edits separate from live switches", async t => {
  const { f, config, read, save } = await settingsFixture(t, "sources.v1");
  config.upstream = { enabled: true, checkMinutes: 60, promptFile: "/review.md" };
  f.sessionTickets = { rows: [{ taskId: "t1" }] };
  const { base, tabs } = await read();
  const session = tabs.find((tab: any) => tab.id === "sessions");
  assert.equal(session?.groups[0].menu[0].target, "/queue?origin=sessions");
  assert.deepEqual(session.groups[0].menu.map((c: any) => c.intent), ["external", "openNew", "copyLink"]);
  assert.ok(session.groups[0].menu.every((c: any) => c.target === "/queue?origin=sessions"));
  assert.match(session.text, /1/);
  const add = { values: {}, action: "addWatch" };
  const edit = { values: { "watch.0.name": "Example", "watch.0.repo": "Up/Example", "watch.0.firstBase": "v1",
    "watch.0.prereleases": "true", "watch.0.custom": "true", "watch.0.checkMinutes": "90" } };
  const edits = [add, edit];
  config.upstream.enabled = false;
  assert.equal((await save({ base, edits: [{ values: { "upstream.enabled": "true" } }] })).status, 409);
  assert.equal((await save({ base, edits })).status, 200);
  const saved = (f.calls.at(-1)?.input as { config: typeof config }).config;
  assert.deepEqual(saved.upstream, config.upstream);
  assert.deepEqual(saved.projects[0].upstreams, [{ name: "Example", repo: "up/example", firstBase: "v1", prereleases: true, checkMinutes: 90 }]);
  assert.equal((await read({ base, edits: [...edits, { values: {}, action: "watch.0:remove" }] })).changes, 0);
});

test("native repair discovers workflow files from the saved project only", async t => {
  const { f, config, read } = await settingsFixture(t, "repair.v1", "workflow-files.v1");
  const directory = join(f.dir, ".github", "workflows");
  mkdirSync(directory, { recursive: true });
  for (const file of ["release.yaml", "ci.yml", "lint.yml", "README.md"]) writeFileSync(join(directory, file), "");
  mkdirSync(join(directory, "nested.yml"));
  config.projects[0].repoPath = f.dir;
  config.projects[0].repairWorkflows = ["ci.yml"];
  const offered = (page: any) => page.tabs.find((x: any) => x.id === "repair").groups.find((x: any) => x.id === "repair.0");
  const page = await read();
  assert.deepEqual(offered(page).workflowFiles, ["lint.yml", "release.yaml"]);
  const edited = await read({ base: page.base, edits: [{ values: { "projects.0.repoPath": "/not-saved" } }] });
  assert.equal(offered(edited).workflowFiles, undefined);
});

test("native repair refreshes one project and workflow while keeping staged choices", async t => {
  const { f, config, read, save } = await settingsFixture(t, "repair.v1");
  const first = config.projects[0];
  first.repairWorkflows = ["ci.yml", "release.yml"];
  config.projects.push({ ...first, name: "Web", key: "WEB", trackerProjectId: "web", runtimeProjectId: "web", githubRepo: "up/web", repairWorkflows: ["ci.yml"] });
  const repairs = config.projects.map((p, i) => ({
    projectId: p.trackerProjectId, project: p.name, repo: p.githubRepo, branch: "main", workflow: "ci.yml", pending: false, repairing: false,
    finished: { id: i + 10, conclusion: "failure", url: "https://example.test/run/" + i },
    following: { id: i + 20, status: "in_progress", url: "https://example.test/follow/" + i },
    lastRepair: { jobId: "job-" + i, runId: i + 1, unrepaired: ["lint"] }, hold: "Waiting for checks",
  }));
  f.queue = { repairs };
  const { base, tabs } = await read();
  const groups = (tabs: any[]) => tabs.find(tab => tab.id === "repair").groups;
  const rows = (tabs: any[]) => groups(tabs).filter((g: any) => g.text === "ci.yml");
  assert.equal(rows(tabs).length, 2);
  assert.deepEqual(rows(tabs)[1].menu.map((m: any) => m.target), [
    "https://github.com/up/web/actions/workflows/ci.yml", "https://example.test/run/1", "https://example.test/follow/1",
    "/runs/job-1", "https://github.com/up/web/actions/workflows/ci.yml",
  ]);
  const draft = { base, edits: [{ values: { "repair.0.workflows": "ci.yml", "repair.0.add": "lint.yml" } }] };
  config.repair.enabled = true;
  repairs[1].finished = { id: 42, conclusion: "success", url: "https://example.test/run/42" };
  repairs[1].hold = "";
  const update = (await read(draft)).tabs;
  assert.deepEqual(rows(update)[0], rows(tabs)[0]);
  assert.match(rows(update)[0].detail, /Waiting for checks/);
  assert.equal(rows(update)[1].menu[1].target, repairs[1].finished.url);
  assert.match(groups(update).find((g: any) => g.text === "release.yml").detail, /Removed/);
  assert.equal((await save(draft)).status, 200);
  const saved = (f.calls.at(-1)?.input as { config: typeof config }).config;
  assert.deepEqual(saved.projects.map(p => p.repairWorkflows), [["ci.yml", "lint.yml"], ["ci.yml"]]);
  assert.deepEqual([saved.enabled, saved.repair.enabled], [config.enabled, true]);
});

test("native project edits invalidate workspace mappings and keep label limits with their project", async t => {
  const { f, config, read, save } = await settingsFixture(t);
  const project = config.projects[0];
  project.priorityLabels = [["ios"], ["web"]];
  project.labelLimits = { ios: 2, web: { mode: "full", limit: 1 } };
  const unavailable = await read();
  assert.match(unavailable.tabs[0].groups[0]?.detail ?? "", /unavailable/);
  f.catalogs.set("sources", { runtime: [], tracker: { name: "Tracker", labels: ["ios", "web"],
    workspaces: [{ id: "other", name: "Other" }], projects: [{ id: "new", workspaceId: "other", name: "New", slug: "NEW" }],
    columns: { new: [{ slug: "todo", name: "Ready" }, { slug: "done", name: "Done", isFinal: true }] } } });
  const { base } = await read();
  const workspace = { values: { "projects.0.workspace": "other" } };
  const moved = await read({ base, edits: [workspace] });
  const fields = moved.tabs[0].groups.flatMap((g: any) => g.fields);
  assert.equal(fields.find((x: any) => x.id === "projects.0.tracker").value, "");
  assert.equal((await save({ base, edits: [{ values: {}, action: "projects.0:remove" }] })).status, 409);
  const rank = { values: {}, action: "projects.0.rank.1:up" };
  assert.equal((await save({ base, edits: [rank] })).status, 200);
  const saved = (f.calls.at(-1)?.input as { config: typeof config }).config;
  assert.deepEqual(saved.projects[0], { ...project, priorityLabels: [["web"], ["ios"]] });
  config.projects.push({ ...project, key: "WEB", trackerProjectId: "web", runtimeProjectId: "web" });
  f.jobs = [{ projectId: project.trackerProjectId, state: "waiting" }];
  const draft = { base: (await read()).base, edits: [{ values: {}, action: "projects.0:remove" }] };
  assert.equal((await save(draft)).status, 409);
});

test("native capacity accepts new model options and refuses a superseded weekly reset", async t => {
  const { f, config, read, save } = await settingsFixture(t);
  const model = config.models[0].model;
  const descriptor = { type: "select", id: "future", options: [{ id: "small" }, { id: "large" }] };
  f.catalogs.set("model-catalog", { providers: [{ instanceId: model.instanceId, driver: "claudeAgent",
    models: [{ slug: model.model, capabilities: { optionDescriptors: [descriptor] } }] }] });
  const window = { name: "weekly", resetsAt: "2030-01-01T00:00:00Z", remaining: 34 };
  f.streams = [{ driver: "claudeAgent", quota: { windows: [window] } }];
  const page = await read(), base = page.base;
  const fields = page.tabs.flatMap((tab: any) => tab.groups.flatMap((g: any) => g.fields));
  const option = fields.find((x: any) => x.text === "future");
  assert.equal(option?.options[1].value, "large");
  assert.equal((await save({ base, edits: [{ action: "models.0:remove", values: {} }] })).status, 409);
  const values = { [option.id]: "large", "concurrency.codex": "0", maxWaitingPRs: "unlimited" };
  assert.equal((await save({ base, edits: [{ values }] })).status, 200);
  const saved = (f.calls.at(-1)?.input as { config: typeof config }).config;
  assert.deepEqual(saved.models[0].model.options, [{ id: "future", value: "large" }]);
  assert.equal(saved.concurrency.codex, 0);
  assert.equal(saved.maxWaitingPRs, null);
  const reset = fields.find((x: any) => x.id === "schedule.off").options.find((o: any) => o.text.includes("Claude"));
  const timer = { base, edits: [{ values: { "schedule.off": reset.value } }] };
  assert.equal((await save(timer)).status, 200);
  window.resetsAt = "2030-01-08T00:00:00Z";
  assert.equal((await save(timer)).status, 409);
});

test("native notifications edit a new server event without sending a test on save", async t => {
  const { f, config, read, save } = await settingsFixture(t);
  const notifications = (page: any) => page.tabs.find((tab: any) => tab.id === "notifications").groups[0];
  assert.equal(notifications(await read())?.actions[0]?.available, false);
  const cowtail = { url: "https://notify.example.test", events: { futureEvent: "off" } };
  f.settings = { ...config, cowtail };
  const page = await read();
  const field = notifications(page).fields.find((x: any) => x.id === "cowtail.futureEvent");
  assert.equal(field.value, "off");
  const change = (v: string) => save({ base: page.base, edits: [{ values: { [field.id]: v } }] });
  assert.equal((await change("unsupported")).status, 409);
  assert.equal((await change("today")).status, 200);
  assert.deepEqual((f.calls.at(-1)?.input as any).config.cowtail.events, { futureEvent: "today" });
  assert.ok(!f.calls.some(call => call.args[0] === "cowtail-test"));
  const send = (Cookie: string) => f.request("/api/cowtail/test", { method: "POST", headers: { Cookie }, body: "{}" });
  assert.equal((await send("")).status, 401);
  assert.equal((await send(f.cookie)).status, 200);
  assert.equal(f.calls.filter(call => call.args[0] === "cowtail-test").length, 1);
});

async function actionFixture(t: TestContext, start = false) {
  const { f, screen } = await nativeFixture(t, "/runs,/runs/:id,/start");
  const ticket = { id: "ticket-8", key: "APP-8", title: "Check the build", projectId: "app", automationReady: true, after: [] };
  f.upNext = { tickets: [ticket] };
  f.ticketKeyRevision = "keys-1";
  f.models = [{ id: "small", name: "Small", model: { model: "original", instanceId: "private" } }];
  Object.assign(f.jobs[0], { threadId: "other-thread" });
  const job = Object.assign(f.jobs[1], { threadId: "private-thread" });
  const route = start ? "/start" : "/runs/:id", subjectId = start ? ticket.id : native.row.id;
  const capabilities = [...native.request.capabilities, "actions", "composer", "picker"];
  const read = async () => (await screen({ route, input: { id: subjectId }, capabilities })).json();
  const page = await read();
  const action = page.head?.buttons?.[0];
  assert.equal(action?.intent, start ? "startRun" : "stopJob", "expected a server-defined action on the detail head");
  assert.equal(action.subjectId, subjectId);
  assert.equal(action.available, true);
  assert.equal(action.verb, "submit");
  assert.equal(action.result.kind, "operation");
  assert.doesNotMatch(JSON.stringify(page), /private|https?:|\bcommand\b/);
  const id = randomUUID();
  const input = { route, subjectId, intent: action.intent, revision: action.revision, parameters: start ? { model: "small" } : {} };
  const send = (changes: object = {}, key = id, cookie = f.cookie) => f.request("/api/native/action", {
    method: "POST", headers: { Cookie: cookie, "Idempotency-Key": key }, body: JSON.stringify({ ...input, ...changes }),
  });
  const prompt = await (await send()).json();
  assert.ok(prompt.confirmation.token);
  assert.equal(f.calls.length, 0);
  const submit = (changes: object = {}, key = id, cookie = f.cookie) => send({ confirmation: prompt.confirmation, ...changes }, key, cookie);
  const recover = () => f.request("/api/operations/" + id, { headers: { Cookie: f.cookie } });
  return { f, job, ticket, action, prompt, read, submit, recover, id };
}

async function composerFixture(t: TestContext) {
  const { f, screen } = await nativeFixture(t, "shell/session,/start,/start/new");
  f.ticketKeyRevision = "one";
  f.models = [{ id: "small", name: "Small", model: { instanceId: "codex", model: "private" } }];
  const hold = { key: "APP-3", reason: "On hold", holdReason: "Which branch?", automationReady: false };
  f.upNext = { tickets: [], onHold: [hold] };
  const read = async (input: object, route = "/start/new") => (await screen({ route, input,
    capabilities: ["rail", "controls", "screen.v1", "start.v1"] })).json();
  const review = (tickets: string, changes = {}) => read({ project: "APP", tickets, model: "small", provider: "auto",
    limits: "idle,reserve,providers", review: "yes", ...changes });
  const send = (item: object, id: string, confirmation?: object) => f.request("/api/native/action", {
    method: "POST", headers: { Cookie: f.cookie, "Idempotency-Key": id },
    body: JSON.stringify({ route: "/start/new", intent: "compose", ...item, confirmation }),
  });
  return { f, read, review, send, hold };
}

test("native composer reviews only included tickets and binds independent limits before dispatch", async t => {
  const { f, review, send } = await composerFixture(t);
  const page = await review("APP-1, APP-3, APP-1, https://example.test/APP-2");
  assert.equal(page.presentation, "native");
  assert.deepEqual(page.decision.items.map((item: any) => item.subjectId), ["APP-1", "APP-2"]);
  assert.match(page.decision.message, /APP-3.*excluded/i);
  assert.match(page.decision.message, /label limits.*apply/i);
  const item = page.decision.items[0], id = randomUUID();
  const prompt = await (await send(item, id)).json();
  assert.ok(prompt.confirmation);
  assert.equal(f.calls.length, 0);
  assert.equal((await send({ ...item, parameters: { ...item.parameters, limits: "labels" } }, id, prompt.confirmation)).status, 409);
  try {
    assert.equal((await send(item, id, prompt.confirmation)).status, 202);
    assert.deepEqual(f.calls.map(call => call.input), [{ requestId: id, manual: true, ticket: "APP-1", model: "small",
      overrideLimits: ["idle", "reserve", "providers"] }]);
  } finally { f.finish({ code: 0, data: { reason: "dispatched" } }); }
});

test("native composer keeps link entry inert and separates an empty start from a named one", async t => {
  const { f, read, review, send } = await composerFixture(t);
  const linked = await read({ link: "app-8" }, "/start");
  assert.equal(linked.form.fields.find((field: any) => field.id === "tickets").value, "8");
  assert.equal(linked.decision, undefined);
  assert.equal((await read({ link: "", review: "yes" }, "/start")).decision, undefined);
  assert.equal((await review("8")).decision.items[0].subjectId, "APP-8");
  const next = await review("", { provider: "antigravity,claudeAgent", model: "auto", limits: "" });
  const id = randomUUID(), item = next.decision.items[0];
  const { confirmation } = await (await send(item, id)).json();
  try {
    assert.equal((await send(item, id, confirmation)).status, 202);
    assert.deepEqual(f.calls.map(call => call.input), [{ manual: true, model: "auto", provider: "claudeAgent,antigravity", requestId: id }]);
  } finally { f.finish({ code: 0, data: { reason: "dispatched" } }); }
});

test("native composer binds the answer to the displayed hold and surfaces partial progress", async t => {
  const { f, read, review, send, hold } = await composerFixture(t);
  const page = await review("3");
  assert.equal(page.head.text, hold.holdReason);
  assert.equal(page.decision, undefined);
  const answer = "Use main";
  const next = await review("3", { hold: page.hold, answer });
  const id = randomUUID(), item = next.decision.items[0];
  const { confirmation } = await (await send(item, id)).json();
  hold.holdReason = "Which version?";
  assert.equal((await send(item, id, confirmation)).status, 409);
  assert.equal((await review("3", { hold: page.hold, answer })).decision, undefined);
  hold.holdReason = page.head.text;
  try {
    assert.equal((await send(item, id, confirmation)).status, 202);
    assert.deepEqual(f.calls.map(call => (call.input as any).answer), [{ text: answer, holdReason: page.head.text, automationReady: false }]);
  } finally { f.finish({ code: 1, data: { message: "Update failed", answerProgress: "Your answer is a comment on the ticket." } }); }
  const result = await read({ receipts: id });
  const row = result.sections[0].rows[0];
  assert.match(row.detail, /Update failed.*comment on the ticket/);
  const restored = await read({ ...row.buttons[0].values, review: "yes" });
  assert.equal(restored.form.fields.find((field: any) => field.id === "answer").value, answer);
  assert.equal(restored.decision, undefined);
  assert.equal(f.calls.length, 1);
});

test("native blocker choices use the saved options and cannot follow a renumbered target", async t => {
  const { f, read, review, send } = await composerFixture(t);
  const id = randomUUID(), item = (await review("8")).decision.items[0];
  const { confirmation } = await (await send(item, id)).json();
  try { assert.equal((await send(item, id, confirmation)).status, 202); }
  finally { f.finish({ code: 1, data: { reason: "blocked-ticket-plan-required", ticket: "APP-8",
    tree: { tickets: [{ id: "t1", key: "APP-1", title: "Blocked", blockedBy: [], runnable: false }] } } }); }
  const row = (await read({ receipts: id })).sections[0].rows[0];
  assert.match(row.detail, /APP-1.*not included/);
  assert.deepEqual(row.buttons.map((b: any) => b.available), [false, true]);
  const choice = (await review("9", { ...row.buttons[1].values, model: "auto", limits: "labels" })).decision.items[0];
  assert.deepEqual(choice.parameters, { model: "small", provider: "auto", limits: "idle,reserve,providers",
    ticket: "APP-8", choice: "all", source: id });
  const follow = randomUUID(), prepared = await (await send(choice, follow)).json();
  assert.ok(prepared.confirmation);
  f.ticketKeyRevision = "two";
  assert.equal((await send(choice, follow, prepared.confirmation)).status, 409);
  assert.deepEqual((await read({ receipts: id })).sections[0].rows[0].buttons, []);
  assert.equal(f.calls.length, 1);
});

test("native investigation requires held work and explicitly includes all limits", async t => {
  const { f, review, send } = await composerFixture(t);
  assert.equal((await review("8", { investigate: "APP-8" })).decision, undefined);
  const { decision } = await review("8", { investigate: "APP-3" });
  assert.match(decision.message, /providers set to Off/);
  const id = randomUUID(), item = decision.items[0];
  const { confirmation } = await (await send(item, id)).json();
  try {
    assert.equal((await send(item, id, confirmation)).status, 202);
    assert.deepEqual(f.calls.map(c => c.input), [{ requestId: id, manual: true, reconcile: "APP-3", model: "small",
      overrideLimits: ["idle", "reserve", "labels", "providers"] }]);
  } finally { f.finish({ code: 0, data: { reason: "dispatched" } }); }
});

test("native action recovers a lost start reply and deduplicates an in-flight delivery", async t => {
  const { f, action, submit, recover, id } = await actionFixture(t, true);
  assert.deepEqual(action.parameters[0].options.map((o: { value: string }) => o.value), ["auto", "small"]);
  try {
    assert.equal((await submit()).status, 202); // Discard the receipt. Only the original key survives.
    assert.equal((await submit()).status, 200);
    assert.equal((await (await recover()).json()).state, "running");
    assert.deepEqual(f.calls, [{ args: ["dispatch", "-"], input: { manual: true, requestId: id, ticket: "APP-8", model: "small" } }]);
  } finally { f.finish({ code: 0, data: { reason: "dispatched", jobId: "new-run" } }); }
  const saved = await (await recover()).json();
  assert.equal(saved.state, "done");
  assert.equal(saved.result.data.jobId, "new-run");
  assert.equal(saved.input.ticketKeyRevision, "keys-1");
  assert.equal((await submit({}, randomUUID())).status, 409);
  assert.equal(f.calls.length, 1);
});

test("native action confirms only the displayed run and never replays a stop", async t => {
  const { f, action, prompt, submit, recover } = await actionFixture(t);
  assert.match(action.consequence, /worktree/);
  assert.match(prompt.title, /APP-1/);
  for (const bad of [{ parameters: { url: "https://example.test" } }, { intent: "shell" }, { command: "stop" }])
    assert.equal((await submit(bad)).status, 400);
  assert.equal((await submit({ subjectId: native.jobs[0].id })).status, 409);
  assert.equal(f.calls.length, 0);
  assert.equal((await submit()).status, 202);
  assert.equal((await (await recover()).json()).result.data.ok, true);
  assert.equal((await submit()).status, 200);
  assert.deepEqual(f.calls.map(c => c.args), [["job-stop", native.row.id]]);
});

test("native action rejects a changed thread, a finished run and a rolled-back surface", async t => {
  const { f, job, read, submit, recover } = await actionFixture(t);
  job.threadId = "replacement";
  assert.equal((await (await submit()).json()).reason, "action-changed");
  Object.assign(job, { state: "complete" });
  const { head } = await read();
  assert.equal(head.buttons[0].available, false);
  assert.match(head.buttons[0].denial, /active/);
  assert.equal((await (await submit()).json()).reason, "action-unavailable");
  Object.assign(job, { state: "waiting", threadId: "private-thread" });
  process.env.FORGE_NATIVE_PREVIEW = "/runs";
  assert.equal((await (await submit()).json()).reason, "action-unavailable");
  assert.equal((await recover()).status, 404);
  assert.equal(f.calls.length, 0);
});

test("native action rechecks the catalog, hold, ticket numbering and chosen parameters", async t => {
  const { f, ticket, submit, recover } = await actionFixture(t, true);
  assert.equal((await submit({ parameters: { model: "unknown" } })).status, 400);
  assert.equal((await (await submit({ parameters: { model: "auto" } })).json()).reason, "confirmation-invalid");
  f.ticketKeyRevision = "keys-2";
  assert.equal((await (await submit()).json()).reason, "action-changed");
  f.ticketKeyRevision = "keys-1";
  Object.assign(f.models[0], { model: { model: "replacement", instanceId: "private" } });
  assert.equal((await (await submit()).json()).reason, "action-changed");
  Object.assign(f.models[0], { model: { model: "original", instanceId: "private" } });
  Object.assign(ticket, { automationReady: false, holdReason: "Needs a decision" });
  assert.equal((await (await submit()).json()).reason, "action-unavailable");
  assert.equal((await recover()).status, 404);
  assert.equal(f.calls.length, 0);
});

test("native action requires the original live session and an unexpired confirmation", async t => {
  const { f, submit, prompt } = await actionFixture(t);
  assert.equal((await submit({}, undefined, "")).status, 401);
  f.time = Date.parse(prompt.confirmation.expiresAt);
  assert.equal((await (await submit()).json()).reason, "confirmation-expired");
  f.time += 31 * 86_400_000;
  assert.equal((await submit()).status, 401);
  assert.equal(f.calls.length, 0);
});

test("native v1 projects a signed-in Runs page without exposing dashboard state", async t => {
  const { f, screen } = await nativeFixture(t, "/runs,/runs/:id");
  assert.equal((await screen({}, "")).status, 401);
  Object.assign(f.jobs[1], { reason: "private diagnostics", thread: { url: "https://private.example" } });
  const response = await screen();
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.equal(page.version, 1);
  assert.equal(page.route, "/runs");
  assert.deepEqual(page.sections[0].rows, [native.row]);
  assert.deepEqual(page.pagination, { offset: 0, limit: 1, total: 2, next: 1 });
  assert.equal(page.navigation.find((tab: { route: string }) => tab.route === "/runs").badge, 1);
  assert.doesNotMatch(JSON.stringify(page), /private|config|enabled/);
});

test("mobile data negotiates records and retains the exact approved operation targets", async t => {
  const { f, screen } = await nativeFixture(t, "/runs,/runs/:id");
  Object.assign(f.jobs[1], { projectId: "app", reason: "private diagnostics", thread: { url: "https://private.example" } });
  const request = (cookie: string) => screen({}, cookie, true);
  assert.equal((await request("")).status, 401);
  const old = await (await screen()).json();
  const data = await (await request(f.cookie)).json();
  assert.equal(data.contract, "forge.data.v1");
  assert.equal(data.revision, old.revision);
  assert.deepEqual(data.pagination, old.pagination);
  assert.deepEqual(data.collections.runs.items[0].link, old.sections[0].rows[0].link);
  assert.equal(data.collections.runs.items[0].id, "run-1");
  assert.equal(data.collections.runs.items[0].facts?.state, "waiting");
  assert.deepEqual(data.collections.runs.items[0].facts?.projects, ["app"]);
  assert.doesNotMatch(JSON.stringify(data), /private|"(layout|sections|panel|heading|control|navigation)":/);
});

test("native dashboard discovery requires a complete server and a compatible session probe", async t => {
  const { f } = await nativeFixture(t, undefined);
  setEnv(t, "FORGE_NATIVE_ROLLBACK", undefined);
  const discover = async (version: string) => (await f.request("/api/auth", {
    headers: { Cookie: f.cookie, "X-Forge-Native": "session", "X-Forge-Dashboard": version },
  })).json();
  const current = await discover("1");
  assert.deepEqual(current.tabs?.map((item: { route: string }) => item.route), ["/", "/queue", "/runs", "/sources", "/controls"]);
  assert.equal((await discover("0")).tabs, undefined);
  assert.equal((await (await f.request("/api/auth", { headers: { Cookie: f.cookie } })).json()).tabs, undefined);
  const read = async (version: string) => (await f.request("/api/native/screen", {
    method: "POST", headers: { Cookie: f.cookie, "X-Forge-Dashboard": version }, body: JSON.stringify(native.request),
  })).json();
  const [supported, older] = await Promise.all([read("1"), read("0")]);
  assert.equal(supported.presentation, "native");
  assert.equal(older.presentation, "legacy");
  process.env.FORGE_NATIVE_ROLLBACK = "1";
  assert.equal((await discover("1")).tabs, undefined);
  assert.equal((await read("1")).reason, "disabled");
  delete process.env.FORGE_NATIVE_ROLLBACK;
  process.env.FORGE_NATIVE_PREVIEW = "shell/session,shell/native,/,/queue,/runs,/sources,/controls";
  assert.equal((await discover("1")).tabs, undefined);
});

test("native surfaces stay off unless the server and installed controls agree", async t => {
  const { screen } = await nativeFixture(t, undefined);
  const result = async (changes = {}) => (await screen(changes)).json();
  const detail = { route: "/runs/:id", input: { id: native.row.id } };
  for (const request of [{}, detail]) assert.deepEqual(await result(request), { presentation: "legacy", reason: "disabled" });
  process.env.FORGE_NATIVE_PREVIEW = "/runs";
  assert.equal((await result({ versions: [0] })).reason, "version");
  assert.equal((await result({ route: "/unknown" })).reason, "unavailable");
  assert.equal((await result({ route: "/queue" })).reason, "disabled");
  process.env.FORGE_NATIVE_PREVIEW = "/runs,/queue";
  assert.equal((await result({ route: "/queue" })).reason, "capability");
  const without = (key: string) => native.request.capabilities.filter((name: string) => name !== key);
  assert.equal((await result({ capabilities: without("segment") })).reason, "capability");
  const partial = await result({ capabilities: without("search") });
  assert.deepEqual(partial.form.fields.map((field: { id: string }) => field.id), ["state"]);
  assert.equal(partial.sections[0].rows[0].link.presentation, "legacy");
  assert.equal((await result(detail)).reason, "disabled");
  process.env.FORGE_NATIVE_PREVIEW = "/runs/:id";
  assert.equal((await result()).reason, "disabled");
  const run = await result(detail);
  assert.equal(run.layout, "detail");
  assert.equal(run.head.text, native.row.text);
  assert.equal(run.head.menu[0].intent, "copyLink");
  assert.equal((await result({ ...detail, input: { id: "gone" } })).state, "error");
  process.env.FORGE_NATIVE_PREVIEW = "/controls";
  const controls = { route: "/controls", input: {} };
  assert.equal((await result(controls)).reason, "capability");
  const destinations = await result({ ...controls, capabilities: ["controls", "rail", "listActions"] });
  const settings = destinations.sections[0].rows.find((row: { id: string }) => row.id === "/settings");
  assert.equal(settings.link.route, "/settings");
  assert.deepEqual(settings.menu.map((item: { intent: string }) => item.intent), ["open", "openNew", "copyLink"]);
});

test("native navigation offers only supported run details and rolls back without losing the address", async t => {
  const { f, screen } = await nativeFixture(t, "shell/session,/run-summary,/runs/:id");
  const session = async () => (await f.request("/api/auth", { headers: { Cookie: f.cookie, "X-Forge-Native": "session" } })).json();
  const capabilities = ["controls", "screen.v1", "rail", "navigation", "lists", "runDetail"];
  const link = async (installed: string[]) => {
    const page = await (await screen({ route: "/run-summary", capabilities: installed, input: {} })).json();
    return page.sections[1].rows[0].link;
  };
  assert.equal((await session()).detail?.route, "/runs/:id");
  const destination = await link(capabilities);
  assert.equal(destination.presentation, "native");
  const read = () => screen({ route: destination.route, input: destination.input, capabilities });
  assert.equal((await (await read()).json()).head.id, destination.input.id);
  assert.equal((await link(["controls", "screen.v1"])).presentation, "legacy");
  process.env.FORGE_NATIVE_PREVIEW = "shell/session,/run-summary";
  assert.equal((await session()).detail, undefined);
  assert.deepEqual(await link(capabilities), { ...destination, presentation: "legacy" });
  assert.equal((await (await read()).json()).presentation, "legacy");
  assert.deepEqual(f.calls, []);
});

test("native summary negotiates a confirmed read and rolls back independently", async t => {
  const route = "/run-summary";
  const { f, screen } = await nativeFixture(t, "shell/session,/runs," + route);
  const capabilities = ["controls", "screen.v1"];
  const read = (input = {}) => screen({ route, input, capabilities });
  const page = await (await read()).json();
  assert.equal(page.presentation, "native");
  assert.equal(page.form.buttons[0].dialog.title, "Apply filters?");
  assert.equal(page.sections[0].rows.find((row: { kind: string }) => row.kind === "meter").value, 1);
  const entry = async () => (await f.request("/api/auth", { headers: { Cookie: f.cookie, "X-Forge-Native": "session" } })).json();
  assert.equal((await entry()).screen.route, route);
  assert.equal((await (await screen({ route })).json()).reason, "capability");
  const filtered = await (await read({ state: "running", query: "APP-2" })).json();
  assert.deepEqual(filtered.sections[1].rows.map((row: { id: string }) => row.id), ["run-2"]);
  assert.equal((await read({ state: "bogus" })).status, 400);
  assert.equal((await read({ intent: "stopJob" })).status, 400);
  process.env.FORGE_NATIVE_PREVIEW = "shell/session,/runs";
  assert.equal((await entry()).screen, undefined);
  assert.equal((await (await read()).json()).reason, "disabled");
  assert.equal((await (await screen()).json()).presentation, "native");
  assert.deepEqual(f.calls, []);
});

test("native filters and pages use validated inputs and the server's run order", async t => {
  const { screen } = await nativeFixture(t, "/runs");
  for (const input of [{ limit: 0 }, { offset: "1" }, { state: "bogus" }, { query: "x".repeat(121) }, { script: "run" }])
    assert.equal((await screen({ input })).status, 400);
  assert.equal((await screen({ route: "https://example.test" })).status, 400);
  const read = async (input: object) => (await screen({ input })).json();
  const page = await read({ offset: 1, limit: 1 });
  assert.equal(page.sections[0].rows[0].id, "run-2");
  assert.equal(page.pagination.next, null);
  assert.equal(page.form.fields[0].value, "open");
  assert.equal((await read({ state: "waiting", query: "APP-2" })).state, "empty");
  const match = await read({ query: "build" });
  assert.equal(match.pagination.total, 1);
  assert.equal(match.sections[0].rows[0].id, native.row.id);
});

test("native revisions follow server-only changes and reject malformed projections", async t => {
  const { f, screen } = await nativeFixture(t, "/runs");
  const read = async () => (await screen()).json();
  const original = await read();
  assert.equal(original.presentation, "native");
  assert.equal((await read()).revision, original.revision);
  const tab = TABS.find(([path]) => path === "/runs");
  assert.ok(Array.isArray(tab));
  const saved = [...tab];
  t.after(() => { tab.splice(0, tab.length, ...saved); });
  tab[1] = "Recent runs";
  const changed = await read();
  assert.equal(changed.panel.text, "Recent runs");
  assert.notEqual(changed.revision, original.revision);
  tab[0] = "https://example.test";
  assert.deepEqual(await read(), { presentation: "legacy", reason: "unavailable" });
  tab[0] = saved[0];
  Object.assign(f.jobs[1], { id: "../invalid" });
  assert.deepEqual(await read(), { presentation: "legacy", reason: "unavailable" });
});

test("launch pages serve only the app shell, and nothing behind them answers without a session", async (t) => {
  const { calls, request } = await webFixture(t);
  for (const path of ['/start?ticket=APP-123', '/start', '/start?ticket=bad']) {
    assert.equal((await request(path)).status, 200, 'launch GET serves only the app shell');
  }
  assert.equal(calls.length, 0, 'launch GETs cannot dispatch');
  assert.equal((await request("/api/state")).status, 401);
  assert.equal((await request('/api/threads/mcp%3Athread/open')).status, 401, 'thread links require authentication');
  assert.equal((await request("/api/tickets/APP-8")).status, 401, "ticket reads require authentication");
  assert.equal((await request("/api/epics/epic-1")).status, 401, "Epic reads require authentication too");
  assert.ok(!calls.some((c) => c.args[0] === "ticket"), "an unauthenticated ticket read never reaches the scheduler");
  assert.equal((await request("/api/pair", { method: "POST" })).status, 401);
  assert.equal(
    (await request("/api/state", { headers: { Host: "attacker.example" } }))
      .status,
    403,
  );
});

test("pairing limits the last forwarded client only behind a loopback proxy", async (t) => {
  const { invalidPair, server } = await webFixture(t);
  let peer = "127.0.0.1";
  server.on("connection", socket => Object.defineProperty(socket, "remoteAddress", { get: () => peer }));
  for (let i = 0; i < 10; i++)
    assert.equal(await invalidPair(`192.0.2.${i}, 198.51.100.1`), 401);
  for (peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    assert.equal(await invalidPair("198.51.100.1"), 429);
    assert.equal(await invalidPair("198.51.100.1, 198.51.100.2"), 401);
  }
  peer = "192.0.2.20";
  assert.equal(await invalidPair("198.51.100.1"), 401, "a remote peer cannot select a forwarded bucket");
});

test("pairing caps failures across clients until the oldest failures expire", async (t) => {
  const f = await signedIn(t);
  const attempt = (client: number) => f.invalidPair(`192.0.2.${client}`);
  for (let i = 1; i <= 60; i++) assert.equal(await attempt(i), 401, `client ${i}`);
  assert.equal(await attempt(61), 429);
  f.time += 60_000;
  assert.equal(await attempt(61), 401);
});

test("native session negotiation recognizes an installed cookie only while valid and opted in", async (t) => {
  setEnv(t, "FORGE_NATIVE_PREVIEW", "/runs");
  const f = await signedIn(t);
  const probe = async (native = true) => (await f.request("/api/auth", {
    headers: { Cookie: f.cookie, ...(native && { "X-Forge-Native": "session" }) },
  })).json();
  assert.equal((await probe()).signedIn, undefined);
  process.env.FORGE_NATIVE_PREVIEW = "shell/session";
  assert.equal((await probe(false)).signedIn, undefined);
  assert.equal((await probe()).signedIn, true);
  f.time += 31 * 86_400_000;
  assert.equal((await probe()).signedIn, false);
  assert.deepEqual(f.calls, []);
});

test("a pairing code signs in once, with a cookie no other site or script can use", async (t) => {
  const { request, secret } = await webFixture(t);
  const pair = await (
    await request("/api/pair", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
    })
  ).json();
  const code = new URLSearchParams(new URL(pair.url).hash.slice(1)).get(
    "pair",
  );
  const signed = await request("/api/session", {
    method: "POST",
    body: JSON.stringify({ code }),
  });
  assert.equal(signed.status, 200);
  const setCookie = signed.headers.get("set-cookie")!;
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Secure/);
  const cookie = setCookie.split(";")[0];
  assert.equal(
    (
      await request("/api/state", {
        headers: {
          Cookie: cookie,
          Host: "192.168.10.25:3848",
          Origin: "http://192.168.10.25:3848",
        },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request("/api/session", {
        method: "POST",
        body: JSON.stringify({ code }),
      })
    ).status,
    401,
    "pairing is single use",
  );
  assert.equal(
    (await request("/api/state", { headers: { Cookie: cookie } })).status,
    200,
  );
  assert.equal(
    (
      await request("/api/state", {
        headers: { Cookie: cookie + "tampered" },
      })
    ).status,
    401,
  );
});

test("a signed-in thread link opens in T3 without dispatching", async (t) => {
  const { calls, request, cookie } = await signedIn(t);
  const opened = await request('/api/threads/mcp%3Athread%2Fwith%20%25/open', { headers: { Cookie: cookie } });
  assert.equal(opened.status, 302);
  assert.equal(opened.headers.get('location'), 't3code://threads/environment/mcp%3Athread%2Fwith%20%25');
  assert.equal(opened.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 0, 'resolving a thread link never dispatches');
});

test("a project icon needs a session and a configured project, and an SVG opened as a page runs nothing", async (t) => {
  const f = await signedIn(t), headers = { Cookie: f.cookie }, svg = "<svg><script>alert(1)</script></svg>";
  f.icons = new Map([["r1", { title: "Fixture", image: { type: "image/svg+xml", body: Buffer.from(svg) } }]]);
  assert.equal((await f.request("/api/projects/p%2F1/icon")).status, 401);
  assert.equal((await f.request("/api/projects/r1/icon", { headers })).status, 404, "only a configured tracker project has an address");
  const icon = await f.request("/api/projects/p%2F1/icon", { headers });
  assert.equal(await icon.text(), svg);
  assert.equal(icon.headers.get("content-type"), "image/svg+xml");
  assert.match(icon.headers.get("content-security-policy")!, /^default-src 'none';.*; sandbox$/);
  assert.match(icon.headers.get("cache-control")!, /^private,/);
});

test("each scheduler switch refuses another origin and edits only its own setting", async (t) => {
  const { calls, request, cookie } = await signedIn(t);
  assert.equal(
    (
      await request("/api/enabled", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://attacker.example" },
        body: '{"enabled":true}',
      })
    ).status,
    403,
  );
  assert.equal(calls.length, 0);
  assert.equal(
    (
      await request("/api/enabled", {
        method: "POST",
        headers: { Cookie: cookie },
        body: '{"enabled":false}',
      })
    ).status,
    200,
  );
  assert.deepEqual(calls.at(-1)?.args, ["pause"]);
  assert.equal(
    (
      await request("/api/upstream/enabled", {
        method: "POST",
        headers: { Cookie: cookie },
        body: '{"enabled":true}',
      })
    ).status,
    200,
  );
  assert.deepEqual(calls.at(-1)?.args, ["upstream-resume"], "the reviews switch edits only upstream.enabled");
  assert.equal(
    (
      await request("/api/triage/enabled", {
        method: "POST",
        headers: { Cookie: cookie },
        body: '{"enabled":false}',
      })
    ).status,
    200,
  );
  assert.deepEqual(calls.at(-1)?.args, ["triage-pause"], "the triage switch edits only triage.enabled");
});

test("web controls use the scheduler socket and never replay an uncertain decision through the CLI", async t => {
  const { dir, request, cookie, calls } = await signedIn(t);
  const commands: ControlCommand[] = [];
  const control = serveControl(dir, async command => {
    commands.push(command);
    return { code: 1, data: { uncertain: true } };
  });
  try {
    await new Promise<void>(resolve => control.once("listening", resolve));
    const confirmation = { targetId: "t-8", version: 17 };
    const response = await request("/api/triage/reports/t-6/close", {
      method: "POST", headers: { Cookie: cookie }, body: JSON.stringify({ confirmation, override: true }),
    });
    assert.deepEqual(commands, [{ type: "triage-report", ticketId: "t-6", action: "close", confirmation }]);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { uncertain: true });
    assert.deepEqual(calls, [], "the scheduler may already have acted");
  } finally {
    await new Promise<void>(resolve => control.close(() => resolve()));
  }
});

test("a triage decision names its report and its action, and refuses another origin", async (t) => {
  const { calls, request, cookie } = await signedIn(t);
  assert.equal((await request("/api/triage/run", { method: "POST", headers: { Cookie: cookie, Origin: "https://attacker.example" }, body: "{}" })).status, 403);
  assert.equal((await request("/api/triage/run", { method: "POST", headers: { Cookie: cookie }, body: "{}" })).status, 200);
  assert.deepEqual(calls.at(-1)?.args, ["triage-run"], "Triage now asks the scheduler for one forced pass");
  assert.equal((await request("/api/triage/reports/t-6/close", { method: "POST", headers: { Cookie: cookie, Origin: "https://attacker.example" }, body: "{}" })).status, 403);
  assert.equal((await request("/api/triage/reports/t-6/close", { method: "POST", headers: { Cookie: cookie }, body: '{"confirmation":{"targetId":"t-8","version":17}}' })).status, 200);
  assert.deepEqual(calls.at(-1)?.args, ["triage-close", "t-6", "--confirm-duplicate", "t-8", "17"]);
  assert.equal((await request("/api/triage/reports/t-6/close", { method: "POST", headers: { Cookie: cookie }, body: '{"reason":"out_of_scope"}' })).status, 200);
  assert.deepEqual(calls.at(-1)?.args, ["triage-close", "t-6", "--reason", "out_of_scope"], "the owner's close reason reaches the scheduler");
  assert.equal((await request("/api/triage/reports/t-6/close", { method: "POST", headers: { Cookie: cookie }, body: '{"reason":"fixed"}' })).status, 400);
  assert.equal((await request("/api/triage/reports/t-6/retry", { method: "POST", headers: { Cookie: cookie }, body: "{}" })).status, 200);
  assert.deepEqual(calls.at(-1)?.args, ["triage-retry", "t-6"], "the owner's decision on a report names the report and the action");
  assert.equal((await request("/api/triage/reports/t-6/promote", { method: "POST", headers: { Cookie: cookie }, body: '{"override":true}' })).status, 200);
  assert.deepEqual(calls.at(-1)?.args, ["triage-promote", "t-6", "--override-limits"], "making a ticket of a report is the owner's third decision, and carries the page's override");
  assert.equal((await request("/api/triage/reports/t-6/run", { method: "POST", headers: { Cookie: cookie }, body: '{"override":true}' })).status, 200);
  assert.deepEqual(calls.at(-1)?.args, ["triage-run", "t-6"], "running one report asks for a forced pass for that report alone");
  assert.equal((await request("/api/triage/reports/t-6/delete", { method: "POST", headers: { Cookie: cookie }, body: "{}" })).status, 404, "only retry, promote, close and run act on a report");
});

test("a plan's overrides, provider, order and dismissals reach the scheduler only when well formed", async (t) => {
  const { calls, request, cookie } = await signedIn(t);
  assert.equal((await request("/api/plans/p-1/overrides", { method: "POST", headers: { Cookie: cookie }, body: '{"overrideLimits":["reserve","labels"]}' })).status, 200);
  assert.deepEqual(calls.at(-1), { args: ["plan-override", "p-1", "-"], input: { overrideLimits: ["reserve", "labels"] } }, "a running plan's overrides go to the scheduler by plan");
  assert.equal((await request("/api/plans/p-1/overrides", { method: "POST", headers: { Cookie: cookie }, body: '{"overrideLimits":[]}' })).status, 200);
  assert.deepEqual(calls.at(-1), { args: ["plan-override", "p-1", "-"], input: { overrideLimits: [] } }, "an empty list respects every limit");
  assert.notEqual((await request("/api/plans/p-1/overrides", { method: "POST", headers: { Cookie: cookie }, body: '{"overrideLimits":["everything"]}' })).status, 200, "an unknown limit is refused");
  assert.deepEqual(calls.at(-1)?.input, { overrideLimits: [] }, "and never reaches the scheduler");
  assert.equal((await request("/api/plans/p-1/provider", { method: "POST", headers: { Cookie: cookie }, body: '{"provider":"codex"}' })).status, 200);
  assert.deepEqual(calls.at(-1), { args: ["plan-provider", "p-1", "-"], input: { provider: "codex" } }, "a plan's provider change goes to the scheduler by plan");
  assert.equal((await request("/api/plans/p-1/provider", { method: "POST", headers: { Cookie: cookie }, body: '{"model":"sol"}' })).status, 200);
  assert.deepEqual(calls.at(-1), { args: ["plan-provider", "p-1", "-"], input: { model: "sol" } }, "a plan's model change goes to the scheduler by plan");
  assert.equal((await request("/api/plans/p-1/provider", { method: "POST", headers: { Cookie: cookie }, body: '{"model":"auto"}' })).status, 200);
  assert.deepEqual(calls.at(-1), { args: ["plan-provider", "p-1", "-"], input: {} }, "auto clears the provider and model");
  assert.equal((await request("/api/plans/p-1/provider", { method: "POST", headers: { Cookie: cookie }, body: '{"provider":"codex","model":"sol"}' })).status, 400, "provider plus explicit model is refused");
  assert.equal((await request("/api/plans/p-1/provider", { method: "POST", headers: { Cookie: cookie }, body: '{"provider":"codex,other"}' })).status, 400, "an unknown provider is refused, alone or beside a known one");
  assert.deepEqual(calls.at(-1), { args: ["plan-provider", "p-1", "-"], input: {} }, "and never reaches the scheduler");
  assert.equal((await request("/api/plans/order", { method: "POST", headers: { Cookie: cookie }, body: '{"ids":["p-2","p-1"]}' })).status, 200);
  assert.deepEqual(calls.at(-1)?.args, ["plan-order", "p-2", "p-1"], "the owner's queue order goes to the scheduler as plan IDs");
  assert.notEqual((await request("/api/plans/order", { method: "POST", headers: { Cookie: cookie }, body: '{"ids":["--model"]}' })).status, 200, "an ID that could read as a flag is refused");
  assert.equal(calls.at(-1)?.args[0], "plan-order", "and never reaches the scheduler");
  assert.equal((await request("/api/plans/p-1/dismiss", { method: "POST", headers: { Cookie: cookie }, body: '{"taskId":"t-9"}' })).status, 200);
  assert.deepEqual(calls.at(-1)?.args, ["plan-dismiss", "p-1", "t-9"], "dismissing a plan ticket forwards the plan and ticket IDs");
  assert.notEqual((await request("/api/plans/p-1/dismiss", { method: "POST", headers: { Cookie: cookie }, body: '{"taskId":"--reset"}' })).status, 200, "a flag-like taskId is refused");
  assert.equal(calls.at(-1)?.args[0], "plan-dismiss", "and never reaches the scheduler");
});

test("a ticket read returns the allowlisted detail, and a failed or malformed one gives nothing away", async (t) => {
  const f = await signedIn(t), { calls, request, cookie } = f;
  const sources = [{ threadId: "work", title: "Import", at: "2026-01-01" }];
  f.sessionTickets = { rows: [{ taskId: "other", sources: [] }, { taskId: "t8", sources, title: "Stale title" }] };
  const read = await request("/api/tickets/app-8", { headers: { Cookie: cookie } });
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { id: "t8", key: "APP-8", title: "Fixture ticket", status: "todo", sessionSources: sources }, "only the matching session sources accompany the scheduler detail");
  assert.deepEqual(calls.at(-1)?.args, ["ticket", "APP-8"], "the key is normalised before it reaches the scheduler");
  assert.equal((await request("/api/tickets/APP-404", { headers: { Cookie: cookie } })).status, 404, "an unknown ticket or project is not found");
  const failed = await request("/api/tickets/APP-500", { headers: { Cookie: cookie } });
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { message: "Could not read the ticket" }, "a failed read does not relay the scheduler's diagnostics");
  const ticketReads = calls.filter((c) => c.args[0] === "ticket").length;
  for (const bad of ["/api/tickets/APP", "/api/tickets/APP-8/extra", "/api/tickets/..%2Fstate", "/api/tickets/APP-8%20--chain"]) assert.equal((await request(bad, { headers: { Cookie: cookie } })).status, 404, `${bad} is not a ticket key`);
  assert.equal(calls.filter((c) => c.args[0] === "ticket").length, ticketReads, "a malformed key never reaches the scheduler");
});

test("Epic reads use the scheduler socket and fall back only for an incompatible service", async t => {
  const { dir, request, cookie, calls } = await signedIn(t);
  const control = serveControl(dir, async command => {
    if (command.type !== "epic") throw new Error("unexpected command");
    if (command.id === "legacy") return { code: 1, data: { message: "Unsupported command" } };
    if (command.id === "missing") return { code: 1, data: { notFound: true } };
    return { code: 0, data: { title: "Live", id: command.id } };
  });
  try {
    await new Promise<void>(resolve => control.once("listening", resolve));
    const read = (id: string) => request("/api/epics/" + id, { headers: { Cookie: cookie } });
    assert.deepEqual(await (await read("epic-1")).json(), { id: "epic-1", title: "Live" });
    assert.equal((await read("missing")).status, 404);
    assert.equal((await (await read("legacy")).json()).title, "Fixture Epic");
    assert.deepEqual(calls.map(call => call.args), [["epic", "legacy"]]);
  } finally {
    await new Promise<void>(resolve => control.close(() => resolve()));
  }
});

test("an Epic read never dispatches, and a failed or malformed one gives nothing away", async (t) => {
  const { calls, request, cookie } = await signedIn(t);
  const epicRead = await request("/api/epics/epic-1", { headers: { Cookie: cookie } });
  assert.equal(epicRead.status, 200);
  assert.deepEqual(await epicRead.json(), { id: "epic-1", title: "Fixture Epic" });
  assert.deepEqual(calls.at(-1)?.args, ["epic", "epic-1"], "an Epic read never dispatches a ticket");
  assert.equal((await request("/api/epics/epic-404", { headers: { Cookie: cookie } })).status, 404);
  const epicFailure = await request("/api/epics/epic-500", { headers: { Cookie: cookie } });
  assert.equal(epicFailure.status, 502);
  assert.deepEqual(await epicFailure.json(), { message: "Could not read the Epic" });
  const epicReads = calls.filter((call) => call.args[0] === "epic").length;
  for (const bad of ["/api/epics/--dispatch", "/api/epics/epic-1/extra", "/api/epics/..%2Fstate"]) assert.equal((await request(bad, { headers: { Cookie: cookie } })).status, 404);
  assert.equal(calls.filter((call) => call.args[0] === "epic").length, epicReads);
});

test("a repeated dispatch request starts one run, and a changed or malformed one is refused", async (t) => {
  const { calls, request, cookie } = await signedIn(t);
  const id = randomUUID(),
    input = { ticket: "app-8", model: "astra", overrideLimits: true };
  const dispatch = () =>
    request("/api/dispatch", {
      method: "POST",
      headers: { Cookie: cookie, "Idempotency-Key": id },
      body: JSON.stringify(input),
    });
  assert.equal((await dispatch()).status, 202);
  assert.equal((await dispatch()).status, 200);
  assert.equal(calls.filter((c) => c.args[0] === "dispatch").length, 1);
  assert.deepEqual(calls.at(-1), { args: ["dispatch", "-"], input: { manual: true, requestId: id, model: "astra", ticket: "APP-8", overrideLimits: true } });
  assert.equal(
    (
      await request("/api/dispatch", {
        method: "POST",
        headers: { Cookie: cookie, "Idempotency-Key": id },
        body: JSON.stringify({ ...input, ticket: "APP-9" }),
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await request("/api/dispatch", {
        method: "POST",
        headers: { Cookie: cookie, "Idempotency-Key": randomUUID() },
        body: JSON.stringify({ model: "astra;touch /tmp/no", ticket: "" }),
      })
    ).status,
    400,
  );
  assert.equal((await request("/api/dispatch", {
    method: "POST", headers: { Cookie: cookie, "Idempotency-Key": id },
    body: JSON.stringify({ ...input, chain: "all" }),
  })).status, 409, "a chain choice is a new request, not an idempotency replay");
  assert.equal((await request("/api/dispatch", {
    method: "POST", headers: { Cookie: cookie, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ model: "astra", allowMissingReadyLabel: true }),
  })).status, 400, "obsolete label-waiver input is rejected");
});

test("two dispatches deduplicate and settle independently", async (t) => {
  const f = await signedIn(t), { calls, request, cookie } = f;
  const id = randomUUID();
  assert.equal((await request("/api/dispatch", { method: "POST", headers: { Cookie: cookie, "Idempotency-Key": id }, body: JSON.stringify({ ticket: "app-8", model: "astra", overrideLimits: true }) })).status, 202);
  const finishFirst = f.finish, secondId = randomUUID();
  const secondInput = { ticket: "APP-9", model: "auto", provider: "codex", overrideLimits: ["labels", "providers"] };
  const second = () => request("/api/dispatch", {
    method: "POST", headers: { Cookie: cookie, "Idempotency-Key": secondId }, body: JSON.stringify(secondInput),
  });
  assert.equal((await second()).status, 202);
  assert.equal((await second()).status, 200, "each request ID deduplicates independently");
  assert.equal(calls.filter(c => c.args[0] === "dispatch").length, 2);
  assert.deepEqual((calls.at(-1)!.input as { overrideLimits: unknown }).overrideLimits, ["labels", "providers"], "a partial override names each limit, including provider capacity");
  f.finish({ code: 1, data: { reason: "quota-exhausted", ticket: "APP-9" } });
  const operation = async (requestId: string) => (await request(`/api/operations/${requestId}`, { headers: { Cookie: cookie } })).json();
  assert.equal((await operation(secondId)).result.data.ticket, "APP-9");
  assert.equal((await operation(id)).state, "running", "settling B must not overwrite A");
  finishFirst({ code: 0, data: { reason: "dispatched", ticket: "APP-8" } });
  const result = await (
    await request(`/api/operations/${id}`, { headers: { Cookie: cookie } })
  ).json();
  assert.equal(result.state, "done");
  assert.equal(result.result.data.ticket, "APP-8");
});

test("the owner's answer to a hold travels beside the dispatch arguments", async (t) => {
  const f = await signedIn(t), { calls, request, cookie } = f;
  const answerId = randomUUID(), answer = { text: " Ship CSV first. ", holdReason: "Choose a format.", automationReady: false };
  const answered = (body: unknown, requestId = randomUUID()) => request("/api/dispatch", { method: "POST", headers: { Cookie: cookie, "Idempotency-Key": requestId }, body: JSON.stringify(body) });
  assert.equal((await answered({ ticket: "APP-1", model: "auto", overrideLimits: ["idle"], answer }, answerId)).status, 202);
  assert.deepEqual(calls.at(-1), { args: ["dispatch", "-"], input: { manual: true, requestId: answerId, model: "auto", ticket: "APP-1", overrideLimits: ["idle"], answer: { ...answer, text: "Ship CSV first." } } }, "the answer travels beside the arguments, never in them");
  f.finish({ code: 0, data: { reason: "dispatched" } });
  for (const bad of [{ answer }, { ticket: "APP-1", chain: "all", answer }, { ticket: "APP-1", answer: { ...answer, text: "x".repeat(4001) } }, { ticket: "APP-1", answer: { text: "No shown hold" } }]) assert.equal((await answered(bad)).status, 400);
});

test("an Epic start uses the dispatch flow and stands alone", async (t) => {
  const f = await signedIn(t), { calls, request, cookie } = f;
  const epicId = randomUUID();
  assert.equal((await request("/api/dispatch", { method: "POST", headers: { Cookie: cookie, "Idempotency-Key": epicId }, body: JSON.stringify({ epic: "epic-1", afterPlanId: "prior", model: "opus", overrideLimits: ["idle"] }) })).status, 202);
  assert.deepEqual(calls.at(-1)!.input, { manual: true, requestId: epicId, model: "opus", epic: "epic-1", afterPlanId: "prior", overrideLimits: ["idle"] }, "an Epic start uses the existing request flow and options");
  f.finish({ code: 0, data: { reason: "plan-started" } });
  for (const other of [{ ticket: "APP-1" }, { chain: "all" }, { upstream: "up/stable" }]) assert.equal((await request("/api/dispatch", { method: "POST", headers: { Cookie: cookie, "Idempotency-Key": randomUUID() }, body: JSON.stringify({ epic: "epic-1", model: "auto", ...other }) })).status, 400, "an Epic start stands alone");
});

test("an upstream review request deduplicates and names one target", async (t) => {
  const f = await signedIn(t), { calls, request, cookie } = f;
  const reviewId = randomUUID(), reviewInput = { upstream: "UP/Stable", model: "auto", overrideLimits: true };
  const review = (input = reviewInput) => request("/api/dispatch", { method: "POST", headers: { Cookie: cookie, "Idempotency-Key": reviewId }, body: JSON.stringify(input) });
  assert.equal((await review()).status, 202);
  assert.deepEqual(calls.at(-1)!.input, { manual: true, requestId: reviewId, model: "auto", upstream: "up/stable", overrideLimits: true });
  assert.equal((await review()).status, 200, "review request IDs deduplicate");
  assert.equal((await request("/api/dispatch", { method: "POST", headers: { Cookie: cookie, "Idempotency-Key": randomUUID() }, body: JSON.stringify({ ...reviewInput, ticket: "APP-1" }) })).status, 400, "review cannot include a ticket");
  assert.equal((await review({ ...reviewInput, upstream: "up/other" })).status, 409, "one ID cannot change review target");
  f.finish({ code: 1, data: { reason: "upstream-not-due" } });
});

test("a reconcile request names its ticket from the address and is an operation like any start", async (t) => {
  const f = await signedIn(t), { calls, request, cookie } = f;
  const reconcileId = randomUUID(), reconcile = (key: string, body: unknown) => request(`/api/tickets/${key}/reconcile`, {
    method: "POST", headers: { Cookie: cookie, "Idempotency-Key": reconcileId }, body: JSON.stringify(body),
  });
  assert.equal((await reconcile("app-8", { model: "auto", overrideLimits: ["idle"] })).status, 202);
  assert.deepEqual(calls.at(-1)?.input, { manual: true, requestId: reconcileId, model: "auto", reconcile: "APP-8", overrideLimits: ["idle"] }, "a reconcile request names its ticket from the address");
  assert.equal((await request(`/api/operations/${reconcileId}`, { headers: { Cookie: cookie } })).status, 200, "a reconcile request is an operation like any start");
  assert.equal((await reconcile("app-8", { model: "auto", overrideLimits: ["idle"], chain: "all" })).status, 400, "a reconcile run takes no chain");
  f.finish({ code: 1, data: { reason: "reconcile-not-needed" } });
  assert.equal(
    (
      await request("/api/operations/not-a-uuid", {
        headers: { Cookie: cookie },
      })
    ).status,
    400,
  );
});

test("a dispatch from a page that predates the restored ticket keys never reaches the scheduler", async (t) => {
  const f = await signedIn(t), { calls, request, cookie } = f;
  const input = { ticket: "app-8", model: "astra", overrideLimits: true };
  const ticketKeyRevision = f.ticketKeyRevision = "restored-keys";
  const beforeCutoverChecks = calls.length;
  for (const revision of [undefined, "previous-keys"]) {
    const staleId = randomUUID();
    const stale = await request("/api/dispatch", {
      method: "POST", headers: { Cookie: cookie, "Idempotency-Key": staleId },
      body: JSON.stringify({ ...input, ticketKeyRevision: revision }),
    });
    assert.equal(stale.status, 202);
    const rejected = await stale.json() as any;
    assert.equal(rejected.state, "done");
    assert.equal(rejected.result.data.reason, "ticket-keys-changed");
    assert.equal(rejected.result.data.notLaunched, true);
    const persisted = await request(`/api/operations/${staleId}`, { headers: { Cookie: cookie } });
    assert.equal((await persisted.json() as any).result.data.reason, "ticket-keys-changed");
  }
  assert.equal(calls.length, beforeCutoverChecks, "old browser requests never reach dispatch");
  const fresh = await request("/api/dispatch", {
    method: "POST", headers: { Cookie: cookie, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ ...input, ticketKeyRevision }),
  });
  assert.equal(fresh.status, 202);
  assert.equal(calls.length, beforeCutoverChecks + 1);
  f.finish({ code: 1, data: { reason: "no-eligible-ticket" } });
});

test("web binding accepts the requested private LAN address but rejects public HTTP exposure", () => {
  assert.equal(
    webConfigSchema.parse({
      host: "192.168.10.25",
      publicOrigin: "http://192.168.10.25:3848",
    }).host,
    "192.168.10.25",
  );
  assert.throws(() => webConfigSchema.parse({ host: "0.0.0.0" }));
  assert.throws(() =>
    webConfigSchema.parse({ publicOrigin: "http://factory.example.test" }),
  );
  assert.throws(() =>
    webConfigSchema.parse({
      publicOrigin: "https://factory.example.test/path",
    }),
  );
});

// One server over a temporary web directory whose files carry a fixed whole-second mtime.
async function staticFixture(run: (get: (path: string, headers?: Record<string, string>) => Promise<{ status: number; headers: Record<string, string>; body: Buffer }>, assets: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "factory-static-")), assets = join(dir, "web"), mtime = new Date("2026-01-01T00:00:00Z");
  const files: Record<string, string | Buffer> = {
    "index.html": "<!doctype html>",
    "app.js": "export {}",
    "styles/base.css": "body {}",
    "vendor/lib.js": "export const v = 1",
    "fonts/face.woff2": Buffer.from("wOF2fixture"),
    "icon.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  };
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(assets, name, ".."), { recursive: true });
    writeFileSync(join(assets, name), body);
    utimesSync(join(assets, name), mtime, mtime);
  }
  const server = createFactoryWeb({
    config: webConfigSchema.parse({ publicOrigin: "https://factory.example.test" }),
    secret: "a".repeat(64),
    dataDir: dir,
    readState: () => ({}),
    assetDir: assets,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const get = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, string>; body: Buffer }>((resolve, reject) => {
      const req = httpRequest(`http://127.0.0.1:${address.port}${path}`, { headers: { Host: "factory.example.test", ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers as Record<string, string>, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });
  try {
    await run(get, assets);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

test("static files carry a content ETag and answer a matching If-None-Match with 304", () =>
  staticFixture(async (get) => {
    for (const [path, cache] of [["/app.js", "no-cache"], ["/styles/base.css", "no-cache"], ["/icon.png", "no-cache"], ["/vendor/lib.js", "max-age=86400"], ["/fonts/face.woff2", "max-age=86400"]]) {
      const first = await get(path);
      assert.equal(first.status, 200, path);
      assert.match(first.headers.etag ?? "", /^"[\w-]+"$/, `${path} carries a strong ETag`);
      assert.equal(first.headers["cache-control"], cache, path);
      // If-None-Match compares weakly, and a list matches on any member.
      for (const tag of [first.headers.etag, `W/${first.headers.etag}`, `"other", ${first.headers.etag}`]) {
        const again = await get(path, { "If-None-Match": tag });
        assert.equal(again.status, 304, `${path} with If-None-Match ${tag}`);
        assert.equal(again.body.length, 0, `${path} 304 has no body`);
        assert.equal(again.headers["cache-control"], cache, `${path} 304 keeps its Cache-Control`);
        assert.equal(again.headers.etag, first.headers.etag);
        assert.equal(again.headers["x-content-type-options"], "nosniff", "304 keeps the security headers");
        assert.match(again.headers["content-security-policy"] ?? "", /default-src 'self'/);
      }
      assert.equal((await get(path, { "If-None-Match": '"stale"' })).status, 200, `${path} with a stale tag is sent in full`);
    }
    assert.equal((await get("/missing.js")).status, 404, "an unknown file is still not found");
    assert.equal((await get("/app.js", { Host: "attacker.example" })).status, 403, "a rejected host still cannot read static files");
  }));

test("the page names its stylesheet by content, so a changed stylesheet is a new address and a new page", t =>
  staticFixture(async (get, assets) => {
    const page = join(assets, "index.html"), sheet = join(assets, "style.css"), at = new Date("2026-01-01T00:00:00Z");
    writeFileSync(page, '<link rel="stylesheet" href="/style.css" />');
    const entry = '@import "styles/base.css";';
    writeFileSync(sheet, entry);
    utimesSync(sheet, at, at);
    const href = (body: Buffer) => /href="(\/style\.css\?v=[\w-]+)"/.exec(body.toString())?.[1];
    let current = await get("/queue");
    const link = href(current.body);
    assert.ok(link, `the page links a versioned stylesheet: ${current.body}`);
    assert.equal((await get(link)).body.toString(), entry, "the versioned address serves the stylesheet");
    const hashes = t.mock.method(crypto, "createHash");
    syncBuiltinESMExports();
    try {
      const again = await get("/");
      assert.deepEqual(again.body, current.body);
      assert.equal(again.headers.etag, current.headers.etag);
      assert.equal(hashes.mock.callCount(), 0, "unchanged routes reuse the rewritten page and stylesheet digest");
    } finally {
      hashes.mock.restore();
      syncBuiltinESMExports();
    }
    writeFileSync(page, "<title>New</title>" + current.body.toString().replace(link, "/style.css"));
    const updated = await get("/", { "If-None-Match": current.headers.etag });
    assert.match(updated.body.toString(), /<title>New/);
    assert.equal(href(updated.body), link);
    current = updated;
    const later = new Date(at.getTime() + 60_000);
    for (const [file, body] of [["styles/base.css", "main {}"], ["style.css", entry.replace("base", "main")]]) {
      writeFileSync(join(assets, file), body);
      utimesSync(join(assets, file), later, later);
      const next = await get("/queue", { "If-None-Match": current.headers.etag });
      assert.equal(next.status, 200, `changing ${file} invalidates the page`);
      assert.ok(href(next.body));
      assert.notEqual(href(next.body), href(current.body));
      current = next;
    }
  }));

test("an unchanged static file is served from memory and a changed one is read again with a new ETag", () =>
  staticFixture(async (get, assets) => {
    const app = join(assets, "app.js"), first = await get("/app.js"), { mtime } = statSync(app);
    assert.equal(first.body.toString(), "export {}");
    // Same size and mtime, different bytes: only a fresh disk read could see them.
    writeFileSync(app, "export []");
    utimesSync(app, mtime, mtime);
    const cached = await get("/app.js");
    assert.equal(cached.body.toString(), "export {}", "a second request for an unchanged file does not read it again");
    assert.equal(cached.headers.etag, first.headers.etag);
    writeFileSync(app, "export const changed = true");
    utimesSync(app, new Date(mtime.getTime() + 60_000), new Date(mtime.getTime() + 60_000));
    const changed = await get("/app.js", { "If-None-Match": first.headers.etag });
    assert.equal(changed.status, 200, "a changed file answers the old tag in full");
    assert.equal(changed.body.toString(), "export const changed = true");
    assert.notEqual(changed.headers.etag, first.headers.etag);
    assert.equal((await get("/app.js", { "If-None-Match": changed.headers.etag })).status, 304);
  }));

test("native list menus keep the nested PR address and filter before selecting matches", async t => {
  const { f, screen } = await nativeFixture(t, "shell/session,/runs,/runs/:id");
  const href = "https://github.com/example/app/pull/42";
  Object.assign(f.jobs[1], { projectId: "app", ticketKey: "APP-1", labels: ["ui", "a,b"], providerDriver: "codex",
    difficulty: "high", priority: "medium", threadId: "private-thread", prUrls: [href, "javascript:bad()"] });
  Object.assign(f.jobs[0], { projectId: "other", labels: ["ui", "hidden"], providerDriver: "codex" });
  const capabilities = [...native.request.capabilities, "listActions", "actions"];
  const read = async (address = "") => (await screen({ capabilities, input: address ? { address } : {} })).json();
  const first = await read();
  const row = first.sections[0].rows[0];
  assert.equal(row.links?.[0]?.href, href, "the PR must own a separate link target");
  assert.equal(row.links.length, 1);
  assert.deepEqual(row.links[0].menu.map((item: any) => item.intent), ["openNew", "copyLink"]);
  assert.deepEqual(row.menu.filter((item: any) => item.swipe).map((item: any) => item.intent), ["external", "session", "stopJob"]);
  assert.equal(row.menu.find((item: any) => item.intent === "stopJob").confirmation, "required");
  assert.equal(JSON.stringify(first).includes("private-thread"), false);
  const running = await read("state=running");
  assert.deepEqual(running.selection.matches.flat(), ["run-2"], "Now excludes waiting tickets from its running count");
  const address = "state=all&order=oldest&projects=app&projects=other&providers=codex&tags=ui&tags=a%2Cb&tagMode=and";
  assert.deepEqual((await read(address)).selection.matches.flat(), ["run-1"]);
  assert.deepEqual((await read(address.replace("and", "or"))).selection.matches.flat(), ["run-1", "run-2"]);
  const empty = await read(address + "&tagsNot=ui&tags=gone");
  assert.equal(empty.state, "empty");
  assert.ok(empty.filters.fields.find((field: any) => field.key === "tags").options
    .some((item: any) => item.id === "gone" && item.title.includes("missing")));
  assert.deepEqual(f.calls, []);
});

test("native filter catalogs keep every project and tag within the array bounds", async t => {
  const { f, screen } = await nativeFixture(t, "/runs");
  const ids = Array.from({ length: 101 }, (_, i) => "p" + i);
  f.jobs = ids.map(id => ({ ...native.jobs[0], id, projectId: id, labels: [id] }));
  const capabilities = [...native.request.capabilities, "listActions"];
  const input = { address: ids.map(id => "projects=" + id).join("&") };
  const page = await (await screen({ capabilities: [...capabilities, "filterPages"], input })).json();
  for (const key of ["projects", "tags", "tagsNot"]) {
    const field = page.filters.fields.find((item: { key: string }) => item.key === key);
    const groups = [field.options, ...field.optionPages ?? []];
    assert.deepEqual(groups.map(group => group.length), [100, 1], key);
    assert.deepEqual(new Set(groups.flat().map(option => option.id)), new Set(ids));
    if (key === "projects") assert.deepEqual([...field.selected, ...field.selectedPages.flat()], ids);
  }
  assert.equal(page.pagination.total, 101);
  assert.equal((await (await screen({ capabilities, input })).json()).presentation, "legacy");
});

test("native ticket panel keeps only this ticket's history and maps unreadable records", async t => {
  const { f, screen } = await nativeFixture(t, "/ticket,/start,/runs/:id");
  const read = async (id: string) => (await screen({ route: "/ticket", input: { id },
    capabilities: [...native.request.capabilities, "ticket", "listActions", "actions", "start.v1"] })).json();
  const description = "**Stable** " + "a".repeat(4090) + "🛠 [untrusted](javascript:bad)";
  f.ticket = { projectId: "app", status: "todo", automationReady: true, description, acceptanceCriteria: "Keep it",
    blockedBy: [{ key: "APP-7", title: "First", done: true }], url: "javascript:bad" };
  f.history = [{ ...native.jobs[0], taskId: "t8", state: "complete" }, native.jobs[1]];
  f.sessionTickets = { rows: [{ taskId: "t8", sources: [
    { threadId: "latest", at: "2026-01-02" }, { threadId: "earlier", at: "2026-01-01" },
  ] }] };
  const page = await read("APP-8");
  assert.equal(page.panel.menu.find((m: any) => m.intent === "thread")?.subjectId, "latest");
  assert.equal(page.presentation, "native");
  const rows = (id: string) => page.sections.find((s: any) => s.id === id).rows;
  assert.equal(rows("description").map((r: any) => r.text).join(""), description);
  assert.equal(rows("waits")[0].link.input.id, "APP-7");
  assert.deepEqual(rows("runs").map((r: any) => r.id), ["run-2"]);
  assert.equal(page.head.links.length, 0);
  assert.equal(page.panel.menu.filter((m: any) => m.intent === "composeTicket").length, 1);
  assert.equal(f.calls.filter(c => c.args[0] === "dispatch").length, 0);
  f.queue = { plans: [{ id: "plan", state: "active", queued: true, tickets: [], target: { id: "t8", key: "APP-8" } }] };
  const queued = await read("APP-8");
  assert.equal(queued.panel.menu.some((m: any) => m.intent === "composeTicket"), false);
  assert.ok(queued.panel.menu.find((m: any) => m.intent === "dismissSession")?.dialog);
  for (const id of ["APP-404", "APP-500"]) {
    const unavailable = await read(id);
    assert.equal(unavailable.state, "error");
    assert.doesNotMatch(JSON.stringify(unavailable), /connection failed|Fixture ticket/);
  }
});

test("native run inspection merges archived and live jobs and keeps partial timing without a stop", async t => {
  const { f, screen } = await nativeFixture(t, "/runs,/runs/:id");
  const capabilities = [...native.request.capabilities, "actions", "listActions", "inspection"];
  const archived = { ...native.jobs[0], id: "past", state: "complete", threadId: "old-thread", historyOnly: true };
  f.history = [archived, { ...native.jobs[0], state: "complete" }];
  const list = async () => (await screen({ capabilities, input: { address: "state=complete" } })).json();
  assert.deepEqual((await list()).selection.matches, [["past"]]);
  f.history = [{ ...archived, id: "second" }];
  assert.deepEqual((await list()).selection.matches, [["past", "second"]]);
  f.report = { job: archived, events: [{ id: 1, time: archived.createdAt, text: "Checks finished", kind: "job.complete" }],
    timing: { rows: [{ label: "Hosted CI", duration: "8m", share: "50%" }], errors: ["Review unavailable"],
      activity: { humanRequests: 2, ci: [{ check: "Core", runs: 2, failures: 1 }] } } };
  const read = async (id: string) => (await screen({ capabilities, route: "/runs/:id", input: { id } })).json();
  const page = await read("past");
  assert.equal(page.head.id, "past");
  assert.ok(!page.head.menu.some((command: any) => command.intent === "stopJob"));
  assert.ok(page.head.menu.some((command: any) => command.intent === "cleanup"));
  const rows = page.sections.flatMap((section: any) => section.rows);
  for (const value of ["8m", "Review unavailable", "Core", "Checks finished", "Human requests"])
    assert.ok(rows.some((row: any) => JSON.stringify(row).includes(value)), value);
  const event = rows.find((row: any) => row.text === "Checks finished");
  assert.equal(event.link?.input.id, "past", "Timeline actions belong to the inspected run");
  assert.ok(event.menu.some((c: any) => c.intent === "copyText"));
  assert.equal(page.panel.menu.some((c: any) => c.intent === "stopJob"), false);
  const active = await read(native.row.id);
  assert.deepEqual(active.panel.menu.find((c: any) => c.intent === "stopJob"),
    active.head.menu.find((c: any) => c.intent === "stopJob"));
  assert.equal((await read("unknown")).state, "error", "a different job's report must not fill the detail");
});

test("native storage separates a fresh check from a review and rejects a replaced selection", async t => {
  const { f, screen } = await nativeFixture(t, "/cleanup");
  const target = { projectId: "app", path: "/fixture/work" };
  const item = { ...target, repository: "/fixture/app", branch: "topic", head: "abc", ownership: "orphan",
    present: true, next: { group: "ready", reason: "No owner", action: "remove" },
    jobs: [{ id: "r1", prUrls: ["https://github.com/example/app/pull/17"] }], bindings: [] };
  f.storage = { items: [item], total: 1, errors: [], groups: { ready: 1 }, actions: [], repositories: [{ path: item.repository }] };
  f.inspection = { ...target, fingerprint: "a".repeat(64), state: "eligible", checks: [], actions: [], bindings: [], jobs: item.jobs,
    workspace: { head: "abc", branch: "topic", changes: [] } };
  const read = async (input = {}) => (await screen({ route: "/cleanup", input,
    capabilities: [...native.request.capabilities, "storage", "listActions", "filterPages"] })).json();
  const inventory = await read();
  assert.equal(inventory.presentation, "native");
  const id = inventory.selection.matches[0][0];
  const row = inventory.sections[0].rows[0];
  const pr = row.menu.find((action: any) => action.intent === "external");
  assert.equal(row.links.find((link: any) => link.id === pr.target)?.href, item.jobs[0].prUrls[0]);
  const checked = await read({ check: id, inspectionId: randomUUID() });
  assert.equal(checked.cleanup, undefined);
  const review = { review: "remove", selected: id, inspectionId: randomUUID() };
  const page = await read(review);
  assert.equal(page.cleanup.items[0].fingerprint, "a".repeat(64));
  assert.equal(page.decision, undefined, "cleanup must never be a launch decision");
  item.head = "replacement";
  assert.equal((await read({ ...review, inspectionId: randomUUID() })).cleanup, undefined);
  assert.deepEqual(f.calls.map(c => [c.args[0], (c.input as any).type]), [["cleanup", "inspect"], ["cleanup", "inspect"]]);
});

async function queueFixture(t: TestContext) {
  const { f, screen } = await nativeFixture(t, "shell/session,/queue");
  f.models = [{ id: "small", name: "Small" }];
  f.upNext = { tickets: [] };
  const read = async (input: object = {}, data = false) => (await screen({ route: "/queue", input: { address: "", offset: "0", pending: "", receipts: "", expanded: "", ...input },
    capabilities: ["rail", "controls", "screen.v1", "listActions", "start.v1", "queue.v1"] }, f.cookie, data)).json();
  const write = (input: object) => f.request("/api/native/queue", {
    method: "POST", headers: { Cookie: f.cookie }, body: JSON.stringify(input),
  });
  return { f, read, write };
}

test("native queue keeps held-only results actionable and a pending chain out of review", async t => {
  const { f, read } = await queueFixture(t);
  const hold = { key: "APP-7", reason: "Owned branch", conflict: "artifacts" };
  f.upNext = { tickets: [], held: [hold], onHold: [{ key: "APP-8", reason: "Waiting", holdReason: "Which branch?" }] };
  const page = await read();
  assert.equal(page.state, "ready");
  const row = page.sections.find((s: any) => s.id === "held").rows[0];
  assert.match(row.detail, /Owned branch/);
  const answerable = page.sections.find((s: any) => s.id === "held").rows[1];
  assert.ok(page.panel.menu.some((c: any) => c.intent === "queueChange" && c.values.action === "pause"),
    "Queue heading must share the reviewed pause command");
  const menu = answerable.menu.map((c: any) => [c.intent, c.target].join(":"));
  assert.equal(new Set(menu).size, menu.length, "Swift must decode both Investigate and Answer and start");
  const inspect = row.menu.find((c: any) => c.text === "Investigate");
  assert.equal((await read(inspect.values)).decision.items[0].parameters.choice, "investigate");
  const pending = await read({ ...inspect.values, pending: "APP-7" });
  assert.equal(pending.decision, undefined);
  assert.match(pending.message, /pending/i);
});

test("native queue refuses a move against a replaced plan without sending a command", async t => {
  const { f, read, write } = await queueFixture(t);
  const plan = (id: string) => ({ id, queued: true, state: "active", model: "auto", overrideLimits: [], tickets: [],
    target: { id, key: "APP-" + id, title: "Build", blockedBy: [] } });
  f.queue = { plans: [plan("1"), plan("2")] };
  const page = await read();
  assert.equal(page.presentation, "native");
  const queued = page.sections.find((s: any) => s.id === "mine").rows[1];
  assert.equal(queued.status?.text, "Queued");
  const menu = queued.menu;
  assert.deepEqual(menu.filter((c: any) => c.swipe).map((c: any) => c.text),
    ["Move to the top", "Change provider", "Cancel queued run"]);
  const move = menu.find((c: any) => c.text === "Move up");
  f.queue = { plans: [plan("3"), plan("2")] };
  assert.equal((await write(move.values)).status, 409);
  assert.deepEqual(f.calls, []);
});

test("native Epic opens just the named tree and explains a blocked outside member", async t => {
  const { f, read } = await queueFixture(t);
  const member = { id: "m", key: "APP-8", title: "Build", blockedBy: [], outside: true, hold: "Needs approval" };
  f.queue = { epics: [
    { id: "one", title: "First", tickets: [{ ...member, key: "APP-9" }] },
    { id: "two", title: "Second", tickets: [member], startBlock: { message: "APP-8 needs approval." } },
  ] };
  const page = await read({ address: "view=epics&open=two" });
  const rows = page.sections.flatMap((s: any) => s.rows);
  assert.deepEqual(rows.filter((r: any) => r.key).map((r: any) => r.key), ["APP-8"]);
  assert.match(rows.find((r: any) => r.key).detail, /Outside this Epic.*Needs approval/);
  assert.match(rows.find((r: any) => r.text === "Second").detail, /APP-8 needs approval/);
  assert.equal(rows.find((r: any) => r.text === "Second").menu.some((c: any) => c.text === "Run Epic"), false);
});

test("native Epic rows, detail and tag filter use the Epic's labels, and a row outside its project's group names it", async t => {
  const { f, read } = await queueFixture(t);
  f.settings = { projects: [{ key: "APP", name: "Example", trackerProjectId: "app" }] };
  const member = (n: number, labels: string[]) => ({ id: "m" + n, key: "APP-" + n, title: "Build", projectId: "app", labels, blockedBy: [] });
  const run = (id: string, title: string, state: string, labels?: string[]) => ({ id, state, model: "auto", overrideLimits: [], createdAt: "2026-01-01", epic: { id, title, labels }, tickets: [member(3, [])] });
  f.queue = { epics: [{ id: "one", title: "Ready one", labels: ["relay"], tickets: [member(1, ["bug"]), member(2, [])] }],
    plans: [run("two", "Running two", "active", ["web"]), run("three", "Finished three", "done", ["app"]), run("old", "Saved before labels", "active")] };
  const rows = async (address: string) => (await read({ address: "view=epics" + address })).sections.flatMap((s: any) => s.rows).filter((r: any) => r.id.startsWith("epic:"));
  const details = async (address: string) => Object.fromEntries((await rows(address)).map((r: any) => [r.text, r.detail]));
  assert.deepEqual(await details(""), { "Ready one": "Ready · 0 of 2 complete · relay", "Running two": "Running · 0 of 1 complete · Auto · web",
    "Saved before labels": "Running · 0 of 1 complete · Auto", "Finished three": "Finished · 0 of 1 complete · Auto · Example · app" });
  assert.equal((await details("&order=newest"))["Ready one"], "Ready · 0 of 2 complete · Example · relay");
  const page = await read({ address: "view=epics&tags=relay" });
  assert.deepEqual(page.filters.fields.find((x: any) => x.key === "tags").options.map((o: any) => o.id), ["app", "bug", "relay", "web"]);
  assert.deepEqual((await rows("&tags=relay")).map((r: any) => r.detail), ["Ready · 0 of 2 complete · relay"], "every ticket of a matching Epic counts");
  assert.deepEqual((await rows("&tags=bug")).map((r: any) => r.detail), ["Ready · 0 of 2 complete · 1 matching · relay"]);
  assert.deepEqual((await rows("&tagsNot=relay&tagsNot=app")).map((r: any) => r.text), ["Running two", "Saved before labels"]);
  assert.equal((await read({ address: "view=epics&epic=two" })).head.detail, "Running · 0 of 1 complete · Auto · web");
  assert.deepEqual((await read()).sections.find((s: any) => s.id === "mine").rows.map((r: any) => r.detail), ["Auto · 0 of 1 done · Example · web", "Auto · 0 of 1 done · Example"]);
});

test("native Epics by project list pinned ones first, running ahead of the other pins", async t => {
  const { f, read } = await queueFixture(t);
  f.settings = { projects: [{ key: "APP", name: "Example", trackerProjectId: "app" }] };
  const tickets = [{ id: "m1", key: "APP-1", title: "Build", projectId: "app", labels: [], blockedBy: [] }];
  const run = (id: string) => ({ id: id + "-plan", state: "active", model: "auto", overrideLimits: [], createdAt: "2026-01-01", epic: { id, title: id }, tickets });
  f.queue = { epics: ["1. Ready", "2. Pinned"].map(id => ({ id, title: id, tickets })), plans: [run("3. Live"), run("9. Pinned live")], pinnedEpics: ["2. Pinned", "9. Pinned live"] };
  assert.deepEqual((await read({ address: "view=epics" })).sections.flatMap((s: any) => s.rows).map((r: any) => r.text),
    ["9. Pinned live", "2. Pinned", "3. Live", "1. Ready"]);
});

test("mobile rows name the projects whose icons they show, an Epic's main one first", async t => {
  const { f, read } = await queueFixture(t);
  f.settings = { projects: [{ key: "API", name: "Server", trackerProjectId: "api" }, { key: "APP", name: "Example", trackerProjectId: "app" }] };
  const member = (n: number, projectId: string, more = {}) => ({ id: "m" + n, key: "APP-" + n, title: "Build", projectId, labels: [], blockedBy: [], ...more });
  const mixed = [member(1, "api"), member(2, "app"), member(3, "app"), member(4, "web", { outside: true })];
  f.queue = { epics: [{ id: "one", title: "Spans two", tickets: mixed }, { id: "two", title: "One project", tickets: [member(5, "app")] }],
    plans: [{ id: "plan", state: "active", model: "auto", overrideLimits: [], createdAt: "2026-01-01", epic: { id: "three", title: "Running" }, tickets: mixed }] };
  f.upNext = { tickets: [{ ...member(6, "api"), automationReady: true, after: [] }] };
  const projects = async (input: object) => {
    const page = await read(input, true);
    assert.equal(page.contract, "forge.data.v1");
    const items = Object.values(page.collections).flatMap((c: any) => c.items);
    return Object.fromEntries(items.map((r: any) => [r.id, r.facts?.projects]));
  };
  const epics = await projects({ address: "view=epics", expanded: "one,two" });
  assert.deepEqual(epics["epic:one"], ["app", "api"]);
  assert.deepEqual(epics["epic:two"], ["app"]);
  assert.deepEqual(epics["one:m1"], ["api"]);
  assert.equal(epics["two:m5"], undefined, "tickets of one project leave the icon to their Epic");
  const queue = await projects({});
  assert.deepEqual(queue["plan:plan"], ["app", "api"]);
  assert.deepEqual(queue["APP-6"], ["api"]);
});

test("native Epic notes and comments preserve long text across bounded rows", async t => {
  const { f, read } = await queueFixture(t);
  const text = "a".repeat(4095) + "🌙" + "final requirement";
  f.epic = { description: text, comments: [{ id: "note", author: "Owner", body: text, createdAt: "2026-01-01" }] };
  const page = await read({ address: "view=epics&epic=two" });
  for (const id of ["notes", "discussion"]) {
    const rows = page.sections.find((s: any) => s.id === id).rows;
    assert.equal(rows.map((r: any) => r.detail).join("") === text, true, id);
    assert.ok(rows.every((r: any) => r.detail.length <= 4096 && r.detail.isWellFormed() && r.format === "markdown"));
  }
});

test("native Epic review binds Start after to a live predecessor and never falls back to immediate dispatch", async t => {
  const { f, read } = await queueFixture(t);
  const before = { id: "run-1", state: "active", epic: { id: "one", title: "First" }, tickets: [] };
  const epics = [{ id: "two", title: "Second", tickets: [], restrictedCount: 0 }];
  f.queue = { epics, plans: [before] };
  const input = { address: "view=epics&epic=two" };
  const page = await read(input);
  assert.equal(page.panel.text, "Fixture Epic");
  const action = page.panel.menu.find((c: any) => c.text === "Run Epic");
  const reviewed = await read({ ...input, ...action.values, afterPlanId: "run-1" });
  const item = reviewed.decision.items[0];
  assert.equal(item.parameters.afterPlanId, "run-1");
  const request = { route: "/queue", intent: "compose", ...item }, id = randomUUID();
  const submit = (confirmation?: object) => f.request("/api/native/action", { method: "POST",
    headers: { Cookie: f.cookie, "Idempotency-Key": id }, body: JSON.stringify({ ...request, confirmation }) });
  const prompt = await (await submit()).json();
  assert.match(prompt.consequence, /First/);
  f.queue = { epics, plans: [] };
  assert.equal((await submit(prompt.confirmation)).status, 409);
  assert.equal(f.calls.some(c => c.args[0] === "dispatch"), false);
});

test("native session selection excludes unavailable and hidden work and rechecks consumption", async t => {
  const { f, read } = await queueFixture(t);
  const source = { threadId: "thread", title: "Meeting", messageId: "private", at: "2026-01-01" };
  const row = (n: number) => ({ key: "APP-" + n, taskId: "t" + n, projectId: "app", title: "Task", sources: [source] });
  f.sessionTickets = { rows: [{ ...row(1), priority: "medium", difficulty: "low" }, { ...row(2), priority: "none", unavailable: "Project not configured" }, { ...row(3), epicId: "hidden" }] };
  const input = { address: "origin=sessions" };
  const page = await read(input);
  const list = page.sections.find((s: any) => s.id === "sessions");
  assert.deepEqual(list?.rows.map((r: any) => r.key), ["APP-1", "APP-2"]);
  assert.deepEqual(list.rows.map((r: any) => r.status?.text), ["Ready", "Blocked"]);
  // The row's icon and key name its project.
  assert.deepEqual(list.rows.map((r: any) => r.detail), ["Meeting · Medium priority · Low difficulty", "Project not configured · Meeting"]);
  assert.equal(list.rows[1].menu.some((c: any) => c.text === "Run"), false);
  assert.doesNotMatch(JSON.stringify(page), /private|APP-3/);
  const review = await read({ ...input, tickets: "APP-1,APP-2", review: "yes" });
  assert.deepEqual(review.decision.items.map((i: any) => i.subjectId), ["APP-1"]);
  assert.match(review.decision.message, /APP-2.*Project not configured/);
  f.sessionTickets = { rows: [row(4)] };
  const response = await f.request("/api/native/action", { method: "POST",
    headers: { Cookie: f.cookie, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ route: "/queue", intent: "compose", ...review.decision.items[0] }) });
  assert.equal(response.status, 409);
  assert.deepEqual(f.calls, []);
});

test("native promoted reports honor journal exclusions and keep direct reports without fabricating provenance", async t => {
  const { f, read } = await queueFixture(t);
  const row = (n: number) => ({ id: "t" + n, key: "APP-" + n, projectId: "app", title: "Report", automationReady: true,
    labels: ["from-user-report"], after: [] });
  f.upNext = { tickets: [row(1), row(2)] };
  f.queue = { triageResults: [{ promotedTicket: { taskId: "t1", listed: false }, data: { ticket: "PRIVATE-1" } }] };
  const page = await read({ address: "origin=reports" });
  assert.deepEqual(page.selection.matches, [["APP-2"]]);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE-1|Open report|APP-1|Remove/);
});

test("mobile Queue retains the last offer when additional facts exceed the phone read budget", async t => {
  const { f, read } = await queueFixture(t);
  f.upNext = { tickets: Array.from({ length: 300 }, (_, i) => ({ key: "APP-" + (i+1), id: "task-" + i,
    title: "Refactor the settings editor. ".repeat(21), projectId: "app", automationReady: true, after: [] })) };
  const old = await read();
  assert.equal(old.presentation, "native");
  const response = await read({}, true);
  assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 512 * 1024, "Mobile projection exceeds 512 KiB");
  const pages = response.collections?.next.more ?? response.sections.find((s: { id: string }) => s.id === "next").rowPages;
  assert.equal(pages.at(-1).at(-1).link.input.id, "APP-300");
});

test("native Queue keeps the last ticket actionable beyond the descriptor array limit", async t => {
  const { f, read } = await queueFixture(t);
  f.upNext = { tickets: Array.from({ length: 101 }, (_, i) => ({ key: "APP-" + (i+1), id: "task-" + i,
    title: "Work", projectId: "app", automationReady: true, after: [] })) };
  const page = await read();
  const next = page.sections.find((s: any) => s.id === "next");
  assert.equal(next.rows.length, 100);
  assert.equal(next.rowPages[0][0].link.input.id, "APP-101");
  const review = await read(next.rowPages[0][0].buttons[0].values);
  assert.deepEqual(review.decision.items.map((i: any) => i.subjectId), ["APP-101"]);
});

async function dashboardFixture(t: TestContext) {
  const { f, screen } = await nativeFixture(t, "shell/session,/,/controls,/activity,/queue,/sources,/ticket");
  f.models = [{ id: "small", name: "Small" }];
  f.upNext = { tickets: [] };
  const capabilities = ["rail", "controls", "screen.v1", "listActions", "start.v1", "queue.v1", "actions", "ticket", "segment",
    "now", "controlsPage", "journal", "inbox", "triage"];
  const read = async (route: string, input: object = {}) => (await screen({ route, input, capabilities })).json();
  const change = (values: object) => f.request("/api/native/operate", {
    method: "POST", headers: { Cookie: f.cookie }, body: JSON.stringify(values),
  });
  return { f, read, change };
}

test("a running Epic offers its provider and override forms on native Now and Epics", async t => {
  const { f, read } = await dashboardFixture(t);
  const epic = { id: "one", title: "First" };
  f.queue = { epics: [{ ...epic, tickets: [] }],
    plans: [{ id: "1", state: "active", model: "auto", provider: "claudeAgent,antigravity", overrideLimits: ["labels"], tickets: [], epic }] };
  const edits = (page: any) => page.sections.flatMap((s: any) => s.rows).find((r: any) => r.text === "First").menu.filter((c: any) => c.values?.edit);
  const now = edits(await read("/")), epics = edits(await read("/queue", { address: "view=epics" }));
  // Now has no form of its own: `review` with a plan opens Queue on installed apps.
  assert.deepEqual(now.map((c: any) => c.intent + ":" + c.target), ["review:provider", "review:overrides"]);
  assert.deepEqual(epics.map((c: any) => c.intent + ":" + c.target), ["editPlan:provider", "editPlan:overrides"]);
  const forms = await Promise.all([...now, ...epics].map((c: any) => read("/queue", c.values)));
  assert.deepEqual(forms.map(page => page.form.fields.map((field: any) => field.id)),
    [["provider", "model"], ["limits"], ["provider", "model"], ["limits"]]);
  assert.deepEqual([forms[0].form.fields[0].value, forms[1].form.fields[0].value], ["claudeAgent,antigravity", "labels"]);
});

test("native Now moves a live run and its badges together", async t => {
  const { f, read } = await dashboardFixture(t);
  const snapshot = async () => {
    const page = await read("/");
    assert.equal(page.presentation, "native");
    return [page.sections.filter((s: any) => s.rows.some((row: any) => row.id === "run-2")).map((s: any) => s.id),
      page.badges["/"], page.badges["/runs"]];
  };
  assert.deepEqual(await snapshot(), [["working"], 1, 1]);
  Object.assign(f.jobs[0], { state: "waiting", reason: "Approve release" });
  assert.deepEqual(await snapshot(), [["needs"], 2, 2]);
  Object.assign(f.jobs[0], { state: "running", prUrls: ["https://github.com/example/app/pull/1"] });
  assert.deepEqual(await snapshot(), [["ci"], 1, 1]);
});

test("native Log filters by kind and only offers known runs", async t => {
  const { f, read } = await dashboardFixture(t);
  f.queue = { journal: ["job.start", "cleanup.check", "job.stop"].map((kind, i) => ({
    id: i + 1, kind, time: "2026-01-02T00:00:00Z", jobId: "run-" + i, text: "Same message",
  })) };
  const page = await read("/activity", { kind: "runs" });
  assert.deepEqual(page.sections?.[0].rows.map((row: any) => [row.detail, row.link?.input.id]), [
    ["job.start", undefined], ["job.stop", "run-2"],
  ]);
});

test("native Controls rejects a stale switch before changing automation", async t => {
  const { f, read, change } = await dashboardFixture(t);
  const page = await read("/controls");
  const resume = page.sections.find((s: any) => s.id === "automation")?.rows[0].buttons[0];
  assert.equal(resume?.text, "Resume automation");
  f.settings = { enabled: true, projects: [{ key: "APP" }] };
  assert.equal((await change(resume.values)).status, 409);
  assert.equal(f.calls.length, 0);
  const current = await read("/controls");
  const pause = current.sections.find((s: any) => s.id === "automation").rows[0].buttons[0];
  assert.equal((await change(pause.values)).status, 200);
  assert.deepEqual(f.calls.map(c => c.args), [["pause"]]);
});

test("native Sources offers discovery first without an inbox and retains pending triage", async t => {
  const { f, read } = await dashboardFixture(t);
  const links = async () => (await read("/sources")).views?.map((v: { address: string }) => v.address);
  const sources = ["/sources?view=discovery", "/sources?view=upstream", "/sources?view=sessions"];
  assert.deepEqual(await links(), sources);
  f.queue = { triageReports: [{ data: { stage: "working", outcome: "waiting", ticket: "IN-1", ticketId: "r1", inboxId: "in", project: "App" }, text: "IN-1 waiting" }] };
  assert.deepEqual(await links(), ["/sources", ...sources]);
});

test("native Inbox shares the reviewed duplicate and rejects a replacement target", async t => {
  const { f, read, change } = await dashboardFixture(t);
  const confirmation = { version: 3, targetId: "original" };
  const data = { stage: "owner", outcome: "triaged", ticket: "IN-8", ticketId: "t8", inboxId: "in", project: "App",
    verdict: "duplicate", duplicateOf: "APP-5", feedback: true, confirmation };
  f.ticket = { inbox: true, projectId: "in" };
  f.queue = { triageReports: [{ data, text: "IN-8 triaged" }] };
  const actions = (page: any) => page.sections?.flatMap((s: any) => s.rows)
    .find((r: any) => r.key === "IN-8")?.menu.filter((c: any) => c.intent === "operate");
  const offered = actions(await read("/sources"));
  const close = offered?.find((c: any) => c.text === "Confirm duplicate");
  assert.equal(close?.swipe, true);
  assert.match(close?.dialog?.message ?? "", /feedback.*APP-5/);
  for (const page of [await read("/"), await read("/ticket", { id: "IN-8" })]) {
    assert.deepEqual(actions(page).map((c: any) => c.text), offered.map((c: any) => c.text));
    assert.doesNotMatch(JSON.stringify(page), /composeTicket|investigateTicket/);
  }
  confirmation.targetId = "replacement";
  assert.equal((await change(close.values)).status, 409);
  assert.equal(f.calls.some(c => c.args[0] === "triage-close"), false);
  confirmation.targetId = "original";
  assert.equal((await change(close.values)).status, 200);
  assert.deepEqual(f.calls.at(-1)?.args, ["triage-close", "t8", "--confirm-duplicate", "original", "3"]);
});

test("native Inbox undo selects only the confirmed report, never the original", async t => {
  const { f, read, change } = await dashboardFixture(t);
  const match = { key: "APP-2", ticketId: "target", project: "App", inboxId: "in", reports: [
    { ticketId: "source", key: "IN-1" }, { ticketId: "confirmed", key: "IN-2", confirmedBy: "forge" },
  ] };
  f.queue = { triageMatches: [match] };
  const matched = (await read("/sources")).sections?.find((s: any) => s.id === "matched");
  const undo = matched?.rows.flatMap((r: any) => r.menu.filter((c: any) => c.intent === "operate"));
  assert.deepEqual(undo?.map((c: any) => c.text), ["Undo IN-2"]);
  assert.equal((await change(undo[0].values)).status, 200);
  assert.deepEqual(f.calls.at(-1)?.args, ["triage-promote", "confirmed"]);
});

test("native Inbox keeps active reports visible without a queue projection and never dispatches them", async t => {
  const { f, read, change } = await dashboardFixture(t);
  f.upNext = undefined;
  const data = { ticket: "IN-4", ticketId: "r4", inboxId: "in", stage: "working", outcome: "triaging", project: "App" };
  f.queue = { triageReports: [{ data, text: "IN-4 triaging" }] };
  const queue = () => read("/queue", { address: "origin=inbox" });
  const rows = (page: any) => page.sections?.find((s: any) => s.id === "working")?.rows;
  for (const page of [await queue(), await read("/sources")]) {
    assert.equal(rows(page)?.[0].key, "IN-4");
    assert.deepEqual(rows(page)[0].menu.map((c: any) => c.intent), ["open", "copyKey"]);
  }
  data.outcome = "waiting";
  const run = rows(await queue())[0].buttons[0];
  assert.equal(run.swipe, true, "Queue Inbox must expose the same confirmed triage action on swipe");
  assert.match(run.dialog.message, /daily limit/);
  assert.equal((await change(run.values)).status, 200);
  assert.deepEqual(f.calls.map(c => c.args), [["triage-run", "r4"]]);
});
