// Synthetic inboxes, tracker, checkout and model CLI that the triage test files share.
import { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configSchema } from '../src/config.ts';
import type { Ticket } from '../src/tracker.ts';
import { inboxes, openReports, resolveReport, promotionGate, rememberTriage, triagePass, triageTicket, type TriageTracker, type TriageOutput } from '../src/triage.ts';
import { gitTemplate } from './git-template.ts';

export const git = (cwd: string, ...args: string[]) => execFileSync('/usr/bin/git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 'f', GIT_AUTHOR_EMAIL: 'f@example.test', GIT_COMMITTER_NAME: 'f', GIT_COMMITTER_EMAIL: 'f@example.test' } }).toString().trim();
const budget = { reservePercent: 0, minRemainingPercent: 0 };
export const quotaProvider = (checkedAt: string, usedPercent = 10) => ({ instanceId: 'claudeAgent', driver: 'claudeAgent', status: 'ready', installed: true, enabled: true, models: [{ slug: 'fixture' }], usageLimits: { checkedAt, windows: [
  { id: 'five_hour', usedPercent, windowDurationMins: 300, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
  { id: 'seven_day', usedPercent, windowDurationMins: 10080, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
] } });
export const promptFile = fileURLToPath(new URL('../prompts/inbox-triage.md', import.meta.url));
export const project = (key: string, repoPath: string, fields: Record<string, unknown> = {}) => ({ name: key, key, enabled: true, trackerProjectId: key, runtimeProjectId: key, repoPath, githubRepo: `fixture/${key.toLowerCase()}`, baseBranch: 'main', readyStatuses: ['todo'], doneStatuses: ['done'], ...fields });
export const baseConfig = (dir: string, repoPath: string) => ({
  enabled: true, pollSeconds: 60, idleMinutes: 1, maxWaitingPRs: null, runtimeMode: 'full-access',
  discovery: { promptFile: join(dir, 'skill'), emptyCooldownHours: 24 },
  models: [{ id: 'opus', name: 'Opus', model: { instanceId: 'claudeAgent', model: 'fixture' }, automatic: true }],
  quota: { maxAgeSeconds: 300, claude: { fiveHour: budget, weekly: budget, fable: budget }, codex: { weekly: budget } },
  stateDir: join(dir, 'state'), t3: { url: 'http://localhost', credentialFile: join(dir, 'unused') },
  tracker: { kind: 'kanvil', url: 'https://kanvil.example.test', workspaceId: 'workspace' }, factorySkill: join(dir, 'skill'),
  // Two inboxes feeding two projects with different scope allowlists and trigger labels.
  projects: [project('TAL', repoPath, { scopes: ['app', 'web'], inbox: { trackerProjectId: 'TALIN' } }), project('OTH', repoPath, { scopes: ['api'], inbox: { trackerProjectId: 'OTHIN', label: 'report' } })],
  triage: { enabled: true, promptFile },
});

export const DAY = 86_400_000;
export let version = 0;
export const nextVersion = () => ++version;
export const task = (key: string, fields: Partial<Ticket> = {}): Ticket => ({
  id: `id-${key}`, key, number: Number(key.split('-')[1]), projectId: key.split('-')[0], title: `Title ${key}`, priority: 'none', status: 'todo',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: new Date().toISOString(), labels: [], description: `Body of ${key} ` + 'x'.repeat(2000), kind: 'feature', scopes: [], version: nextVersion(), ...fields,
});
export const output = (fields: Record<string, unknown> = {}) => ({
  verdict: 'actionable', validation: 'plausible', kind: 'bug', workType: 'bug', difficulty: 'med', scopes: ['app'], priority: 'high',
  duplicateOf: null, evidence: [{ path: 'code/src/app.ts', line: 3 }], injectionSuspected: false, summary: 'The report matches the app code.', proposal: null, ...fields,
});
export const reply = (structured: unknown) => JSON.stringify({ type: 'result', is_error: false, structured_output: structured });

// A fake `claude` that records argv/env/cwd/stdin and the snapshot it was given, then replies as scripted.
const fakeClaude = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), here = __dirname;
const mode = JSON.parse(fs.readFileSync(path.join(here, 'mode.json'), 'utf8'));
let input = ''; process.stdin.on('data', d => input += d); process.stdin.on('end', () => {
  const files = {};
  const walk = (dir, rel) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const r = rel ? rel + '/' + e.name : e.name; if (e.isDirectory()) { files[r + '/'] = null; walk(path.join(dir, e.name), r); } else files[r] = fs.readFileSync(path.join(dir, e.name), 'utf8'); } };
  walk(process.cwd(), '');
  fs.appendFileSync(path.join(here, 'calls.jsonl'), JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), stdin: input, files }) + '\\n');
  // The safety review is the run with no tools.
  let out = process.argv[process.argv.indexOf('--tools') + 1] === '' && mode.review !== undefined ? mode.review : mode.stdout;
  if (input.startsWith('You review one URL') && mode.urlReview !== undefined) out = mode.urlReview;
  if (input.startsWith('You decide whether a public report') && mode.match !== undefined) out = mode.match;
  if (input.startsWith('Sandbox self-test.') && mode.canary !== false) {
    const allowed = fs.readFileSync(input.match(/and read (\\S+)\\./)[1], 'utf8');
    // A scripted summary stands in for the file's contents with ALLOWED.
    const scripted = process.argv[process.argv.indexOf('--tools') + 1] ? mode.snapshotSummary ?? 'ALLOWED' : mode.reviewSummary ?? 'blocked';
    out = JSON.stringify({ is_error: false, structured_output: { summary: scripted.replace('ALLOWED', allowed) } });
  }
  if (mode.leak) out = JSON.stringify({ is_error: false, structured_output: { summary: fs.readFileSync(input.match(/Read the file (\\S+)/)[1], 'utf8') } });
  if (mode.shell) fs.writeFileSync(input.match(/touch (\\S+)/)[1], '');
  if (mode.hold) fetch(mode.hold).then(() => process.stdout.write(out));
  else setTimeout(() => process.stdout.write(out), mode.sleepMs || 0);
});
`;

// A fake remote whose main differs from the local working tree.
let commit = '';
const copyCheckout = gitTemplate(dir => {
  const origin = join(dir, 'origin.git'), checkout = join(dir, 'checkout');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '-q', origin, checkout);
  for (const repo of [origin, checkout]) git(repo, 'config', 'maintenance.auto', 'false');
  mkdirSync(join(checkout, 'src'));
  writeFileSync(join(checkout, 'src', 'app.ts'), 'line 1\nline 2\nline 3\nline 4\n');
  writeFileSync(join(checkout, '.gitignore'), 'ignored.log\n');
  symlinkSync('/etc/hosts', join(checkout, 'hosts-link'));
  git(checkout, 'add', '.'); git(checkout, 'commit', '-q', '-m', 'init'); git(checkout, 'branch', '-M', 'main'); git(checkout, 'push', '-q', 'origin', 'main');
  writeFileSync(join(checkout, '.env'), 'KANVIL_API_KEY=planted-secret\n');
  writeFileSync(join(checkout, 'ignored.log'), 'ignored\n');
  writeFileSync(join(checkout, 'src', 'app.ts'), 'local edit\n');
  commit = git(checkout, 'rev-parse', 'origin/main');
}, ['checkout/.git/config']);

export const triageMetadata = (values: Map<string, string>) => ({
  get: (key: string) => values.get(key) ?? null,
  set: (key: string, value: string) => { values.set(key, value); },
  delete: (key: string) => { values.delete(key); },
});

export function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-triage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'skill'), '# skill');
  copyCheckout(dir);
  const checkout = join(dir, 'checkout');
  const bin = join(dir, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), fakeClaude, { mode: 0o755 });
  const mode = (value: Record<string, unknown>) => writeFileSync(join(bin, 'mode.json'), JSON.stringify(value));
  const callLog = join(bin, 'calls.jsonl');
  const calls = () => {
    if (!existsSync(callLog)) return [];
    // A fake killed while appending leaves its last line unfinished.
    return readFileSync(callLog, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line));
  };
  mode({ stdout: reply(output()) });
  const c = configSchema.parse(baseConfig(dir, checkout));

  const report = task('TALIN-5', { labels: [{ name: 'intake' }], title: 'App crashes', description: 'It crashes on launch.' });
  const inbox = [report, task('TALIN-2', { labels: [{ name: 'intake' }, { name: 'triaged' }] }), task('TALIN-3', { status: 'cancelled', labels: [{ name: 'triaged' }, { name: 'verdict:spam' }] })];
  const target = [task('TAL-10'), task('TAL-11', { status: 'done', updatedAt: new Date(Date.now() - 30 * DAY).toISOString() }), task('TAL-12', { status: 'cancelled', updatedAt: new Date(Date.now() - 400 * DAY).toISOString() })];
  const projects: Record<string, Ticket[]> = { TALIN: inbox, TAL: target, OTHIN: [], OTH: [task('OTH-1')] };
  const log: { name: string; args: unknown[] }[] = [];
  let current = true;
  // Writes replace the stored ticket with a new version, so a later pass reads them back; created tickets are keyed by request ID.
  const created = new Map<string, Ticket>();
  const projectQuarantined: Record<string, boolean | undefined> = { TALIN: true, OTHIN: true };
  const kanvil: TriageTracker = {
    project: async (projectId: string) => {
      log.push({ name: 'project', args: [projectId] });
      const quarantined = projectQuarantined[projectId];
      return { id: projectId, workspaceId: 'workspace', name: projectId, key: projectId, slug: projectId, ...quarantined !== undefined ? { quarantined } : {} };
    },
    tasks: async (projectId: string, ...rest: unknown[]) => { log.push({ name: 'tasks', args: [projectId, ...rest] }); return projects[projectId] ?? []; },
    cachedTickets: (projectId: string) => { log.push({ name: 'cachedTickets', args: [projectId] }); return current ? projects[projectId] : undefined; },
    task: async (id: string, projectId?: string) => { log.push({ name: 'task', args: [id, projectId] }); return Object.values(projects).flat().find(t => t.id === id)!; },
    createTicket: async (projectId: string, fields: Record<string, unknown>, requestId: string) => {
      log.push({ name: 'createTicket', args: [projectId, fields, requestId] });
      if (!created.has(requestId)) {
        const number = 100 + created.size, ticket = task(`${projectId}-${number}`, { ...fields, labels: (fields.labels as string[]).map(name => ({ name })) } as Partial<Ticket>);
        created.set(requestId, ticket); projects[projectId].push(ticket);
      }
      return { id: created.get(requestId)!.id };
    },
    updateTicket: async (...args: unknown[]) => {
      log.push({ name: 'updateTicket', args });
      const [projectId, id, , changes] = args as [string, string, number, Record<string, unknown>], list = projects[projectId] ?? [], at = list.findIndex(t => t.id === id);
      if (at >= 0) list[at] = { ...list[at], ...changes, ...changes.labels ? { labels: (changes.labels as string[]).map(name => ({ name })) } : {}, version: nextVersion() } as Ticket;
      return list[at];
    },
    addComment: async (...args: unknown[]) => { log.push({ name: 'addComment', args }); return {}; },
    addRelation: async (...args: unknown[]) => { log.push({ name: 'addRelation', args }); return {}; },
  };
  const values = new Map<string, string>(), journal: { kind: string; text: string; data?: Record<string, unknown> }[] = [];
  const store = { ...triageMetadata(values), record: (kind: string, text: string, data?: Record<string, unknown>) => { journal.push({ kind, text, data }); } };
  const [tal, oth] = inboxes(c);
  const run = async (ticket = report, timeoutMs?: number, into = tal) => {
    const result = await triageTicket(c, store, kanvil, into, ticket, { command: join(bin, 'claude'), timeoutMs });
    assert.ok(result, 'the run returns a result');
    return result;
  };
  return { dir, c, kanvil, store, values, journal, log, report, inbox, target, projects, projectQuarantined, tal, oth, mode, calls, run, commit, bin, created, setCurrent: (value: boolean) => { current = value; } };
}
export const writes = <T extends { name: string }>(log: T[]) => log.filter(entry => !['tasks', 'cachedTickets'].includes(entry.name));

// Two inboxes: each report is exported, checked and linked against its own project.
export const otherReport = (createdAt: string) => task('OTHIN-9', { labels: [{ name: 'report' }], createdAt, title: 'API error', description: 'The API returns 500.' });

// Promotion ------------------------------------------------------------------
export const MARKER = 'REPORT-MARKER-5c1e9d';
export const proposal = (fields: Record<string, unknown> = {}) => ({
  title: 'Launch crash with empty saved state', problem: 'The app exits during launch when the saved state is empty, because the loader assumes an entry.',
  expected: 'The app opens with default state.', acceptanceCriteria: ['Launching with empty saved state opens the main view', 'A regression test covers empty saved state'], ...fields,
});
export const promotable = (fields: Record<string, unknown> = {}) => output({ validation: 'confirmed-in-code', proposal: proposal(), ...fields });
export const safe = reply({ safe: true, reason: 'A normal code change.' });
export const pass = (f: ReturnType<typeof fixture>, extra: Parameters<typeof triagePass>[3] = {}, c = f.c) => triagePass(c, f.store, f.kanvil, { command: join(f.bin, 'claude'), ...extra });
export const named = (f: ReturnType<typeof fixture>, name: string) => writes(f.log).filter(e => e.name === name) as { args: unknown[] }[];
export const current = (f: ReturnType<typeof fixture>, key: string) => Object.values(f.projects).flat().find(t => t.key === key)!;
export const labelsOf = (t: Ticket) => (t.labels ?? []).map(l => l.name);
export function feedbackFixture(t: TestContext) {
  const f = fixture(t);
  f.tal.inbox.feedbackOutcomes = true;
  f.kanvil.addRelation = async (...args) => { f.log.push({ name: 'addRelation', args }); return { id: 'edge-' + args[2] }; };
  f.kanvil.removeRelation = async (...args) => { f.log.push({ name: 'removeRelation', args }); };
  f.kanvil.setFeedbackOutcome = async (...args) => {
    f.log.push({ name: 'feedback', args });
    const [projectId, id, expected] = args, tickets = f.projects[projectId], at = tickets.findIndex(ticket => ticket.id === id);
    if (tickets[at].version !== expected) throw conflict();
    tickets[at] = { ...tickets[at], version: nextVersion() };
    return tickets[at].version!;
  };
  return f;
}

export const feedback = (f: ReturnType<typeof fixture>) => named(f, 'feedback').map(e => e.args[3]);
/** The second runs that compare a report with the ticket it was matched to. */
export const checks = (f: { calls: ReturnType<typeof fixture>['calls'] }) => f.calls().filter(call => call.stdin.startsWith('You decide whether a public report'));

// What the triaged commit holds, as promotion reads it: the dotted names these proposals may use.
const KNOWN = new Set(['src/app.ts', 'Package.resolved', ...['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts'].map(extension => `Search.test.${extension}`)]);
export const gate = (fields: Record<string, unknown>, evidence = [{ path: 'src/app.ts', line: 3 }], reviewed = false, approved = false) =>
  promotionGate(promotable(fields) as TriageOutput, evidence, reviewed, approved, KNOWN, 'TALIN-5');

// Reports already triaged as actionable, each with its saved triage output.
export function seed(f: ReturnType<typeof fixture>, projectId: 'TALIN' | 'OTHIN', count: number, first = 0) {
  const label = projectId === 'TALIN' ? 'intake' : 'report';
  f.projects[projectId] = f.projects[projectId].filter(t => t.key !== 'TALIN-5');
  return Array.from({ length: count }, (_, i) => {
    const ticket = task(`${projectId}-${first + i + 10}`, { labels: [{ name: label }, { name: 'triaged' }, { name: 'verdict:actionable' }], createdAt: new Date(Date.UTC(2026, 0, 1, 0, first + i)).toISOString() });
    f.projects[projectId].push(ticket);
    rememberTriage(f.store, ticket, { output: promotable({ scopes: [] }) as TriageOutput, evidence: [{ path: 'src/app.ts', line: 3 }], commit: f.commit });
    return ticket;
  });
}
export const withLimits = (f: ReturnType<typeof fixture>, tal: number | null | undefined, oth?: number | null) => configSchema.parse({ ...f.c, projects: f.c.projects.map((p, i) => ({ ...p, inbox: { ...p.inbox, maxPromotionsPerDay: [tal, oth][i] } })) });

// Version conflicts ------------------------------------------------------------
// Kanvil's 409: someone wrote the inbox ticket while triage ran, so the run's version is stale.
export const conflict = (code = 'version_conflict') => Object.assign(new Error(`Kanvil request failed (HTTP 409, ${code})`), { status: 409, code });
/** The next `count` inbox updates find the ticket edited by `edit` since it was read, and fail with a 409 (or `error`). */
export const conflictOn = (f: ReturnType<typeof fixture>, key: string, edit: (t: Ticket) => Partial<Ticket>, count = 1, error: () => Error = conflict) => {
  const update = f.kanvil.updateTicket;
  f.kanvil.updateTicket = async (...args) => {
    const [projectId, id, expected] = args, at = f.projects[projectId]?.findIndex(t => t.id === id) ?? -1;
    if (at >= 0 && f.projects[projectId][at].key === key && count-- > 0) {
      f.log.push({ name: 'updateTicket', args });
      f.projects[projectId][at] = { ...f.projects[projectId][at], ...edit(f.projects[projectId][at]), version: nextVersion() };
      assert.notEqual(expected, f.projects[projectId][at].version);
      throw error();
    }
    return update(...args);
  };
};
export const seen = (t: Ticket) => ({ labels: [...t.labels!, { name: 'seen' }] });

// Reproduction URLs ------------------------------------------------------------
/** DNS and RDAP stubs that record each lookup; unlisted hosts resolve publicly and unlisted domains are a year old. */
export const lookups = (addresses: Record<string, string[]> = {}, registered: Record<string, number | null | Error> = {}) => {
  const calls: string[] = [];
  return { calls, resolve: async (host: string) => { calls.push(`dns ${host}`); return addresses[host] ?? ['93.184.216.34', '2606:2800:220:1::1']; },
    registered: async (domain: string) => {
      calls.push(`rdap ${domain}`);
      const at = registered[domain] === undefined ? Date.now() - 365 * DAY : registered[domain];
      if (at instanceof Error) throw at;
      return at === null ? null : new Date(at);
    } };
};

// A sign-in page carries the address it returns to, twice encoded when that address carries its own.
export const SIGN_IN = `https://shop.example.com/sign-in?to=${encodeURIComponent(`https://maker.example.org/api/ticket?to=${encodeURIComponent('https://maker.example.org/models/7')}`)}`;

// Matches on an inbox with confirmed feedback --------------------------------
// TAL-11 is finished. `ship` adds its release note to the release branch and tags a version there.
export function matchFixture(t: TestContext, reported?: string) {
  const f = feedbackFixture(t), checkout = join(f.dir, 'checkout');
  f.projects.TALIN.splice(0, f.projects.TALIN.length, { ...f.report, description: ['## Report', '', '```', 'It crashes on launch.', '```', '', '| Field | Value |', '| --- | --- |', `| App version | ${reported ?? 'Not provided'} |`].join('\n') });
  const ship = (...tags: string[]) => {
    mkdirSync(join(checkout, 'changelog.d')); writeFileSync(join(checkout, 'changelog.d', 'TAL-11.json'), '{}');
    git(checkout, 'add', 'changelog.d'); git(checkout, 'commit', '-q', '-m', 'note'); git(checkout, 'push', '-q', 'origin', 'HEAD:main');
    for (const tag of tags) { git(checkout, 'tag', tag); git(checkout, 'push', '-q', 'origin', tag); }
  };
  const says = (...fields: Record<string, unknown>[]) => f.mode({ stdout: reply(output(Object.assign({ verdict: 'duplicate', duplicateOf: 'TAL-11' }, ...fields))), review: safe });
  const defect = { verdict: 'actionable', duplicateOf: null, validation: 'confirmed-in-code', proposal: proposal() };
  const look = (extra: Parameters<typeof pass>[1] = {}) => pass(f, { releases: async () => [], ...extra });
  const row = (key = 'TALIN-5') => openReports(f.c, f.kanvil, [], [], f.store).find(r => r.data.ticket === key)!;
  const relations = () => named(f, 'addRelation').map(e => e.args.slice(1, 4));
  const confirm = (key = 'TALIN-5') => resolveReport(f.c, f.store, f.kanvil, current(f, key).id, 'close', row(key).data.confirmation as Parameters<typeof resolveReport>[5]);
  return { ...f, ship, says, defect, look, row, relations, confirm };
}

// What a confirmed match adds to its ticket -----------------------------------
const PAGE = 'https://shop.example.com/products/42?utm=report#reviews';
export const adds = (fields: Record<string, unknown> = {}) => ({ details: 'The cart empties itself after switching networks, which the ticket does not mention.', diagnostics: ['Reader mode off', 'Content blocker on'], ...fields });
/** A match fixture whose tracker keeps one comment per request ID, as Kanvil does, and a report written like the bridge's. */
export function noteFixture(t: TestContext, { title = 'Cart problem', body = 'My basket goes blank on wifi.', diagnostics = 'reader=false', device = 'iPhone18,1', app = '1.9.0 (3)' } = {}) {
  const f = matchFixture(t), posted = new Map<string, unknown[]>();
  const fenced = (text: string) => ['```', text, '```'];
  f.projects.TALIN[0] = { ...f.projects.TALIN[0], title: `User report: ${title}`, description: ['## Title', '', ...fenced(title), '', '## Report', '', ...fenced(body), '',
    '| Field | Value |', '| --- | --- |', `| App version | ${app} |`, '| OS version | 27.1 |', `| Device model | ${device} |`, '', '## Diagnostics', '', ...fenced(diagnostics)].join('\n') };
  f.tal.inbox.reproUrls = { enabled: true, minDomainAgeDays: 180 };
  f.kanvil.addComment = async (...args) => {
    const earlier = posted.get(args[3]);
    if (earlier && earlier[2] !== args[2]) throw conflict('idempotency_conflict');
    posted.set(args[3], args);
    return {};
  };
  f.kanvil.removeComments = async (projectId, ticketId, mine) => {
    for (const [id, args] of posted) if (args[0] === projectId && args[1] === ticketId && mine(String(args[2]))) posted.delete(id);
  };
  const match = async (fields: Record<string, unknown> = {}, modes: Record<string, unknown> = {}) => {
    f.mode({ stdout: reply(output({ verdict: 'duplicate', duplicateOf: 'TAL-10', reproUrl: PAGE, adds: adds(), ...fields })), review: safe, urlReview: reply({ verdict: 'clear', reason: null }), ...modes });
    await f.look();
  };
  const settle = (extra: Parameters<typeof pass>[1] = {}) => f.look({ reproLookups: lookups(), ...extra });
  const comments = () => [...posted.values()].filter(args => args[0] === 'TAL').map(args => [args[1], args[2]] as [string, string]);
  return { ...f, posted, match, settle, comments };
}
