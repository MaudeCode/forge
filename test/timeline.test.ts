import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.ts';
import { T3 } from '../src/t3/clients.ts';
import { Store, type Job } from '../src/store.ts';
import { collectTimeline } from '../src/timeline.ts';
import { v2Thread } from './v2-fixture.ts';

// Synthetic T3 turn items and journal events. No live T3, threads or jobs.
const at = (minute: number) => new Date(Date.UTC(2026, 2, 1, 10, minute)).toISOString();
const item = (threadId: string, id: string, type: string, start: number, end: number | null, extra: Record<string, unknown> = {}) => ({
  id, threadId, type, runId: `${threadId}-turn`, ordinal: start, status: end === null ? 'running' : 'completed',
  startedAt: at(start), completedAt: end === null ? null : at(end), updatedAt: at(end ?? start), ...extra,
});
const command = (threadId: string, id: string, input: string, start: number, end: number | null) =>
  item(threadId, id, 'command_execution', start, end, { input, exitCode: end === null ? undefined : 0, output: 'omitted' });

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-timeline-'));
  const store = new Store(join(dir, 'state'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const credentialFile = join(dir, 'credential.json');
  writeFileSync(credentialFile, JSON.stringify({ token: 'fixture-token' }));
  const t3 = new T3({ url: 'http://t3.invalid', credentialFile });
  const lineage = (parentThreadId: string) => ({ rootThreadId: 'job', parentThreadId, relationshipToParent: 'subagent' });
  const threads = [v2Thread({ id: 'job' }), v2Thread({ id: 'child', lineage: lineage('job') }), v2Thread({ id: 'other' })];
  const archived = [v2Thread({ id: 'grandchild', lineage: lineage('child'), archivedAt: at(50) })];
  // The job thread's recent window holds its last turn; the older page behind the cursor holds the first.
  const bounded: Record<string, { items: unknown[]; cursor: string | null }> = {
    job: { cursor: 'older', items: [
      item('job', 'u2', 'user_message', 30, 30, { runId: 'job-turn-2', text: 'Continue', messageId: 'm2' }),
      { ...command('job', 'ci', 'cd /repo && gh pr checks 12', 32, 34), runId: 'job-turn-2' },
      { ...item('job', 'mcp', 'dynamic_tool', 35, 36, { toolName: 'get_ticket', toolSource: { key: 'mcp:kanvil' } }), runId: 'job-turn-2' },
      { ...command('job', 'unstarted', 'npm test', 0, null), startedAt: null, runId: 'job-turn-2' },
      { ...command('job', 'open', 'npx tsc --noEmit', 55, null), runId: 'job-turn-2' },
      item('job', 'a2', 'assistant_message', 40, 41, { runId: 'job-turn-2', text: 'Done', messageId: 'm3' }),
    ] },
    child: { cursor: null, items: [command('child', 'build', 'npm run build', 12, 14), command('child', 'custom', 'make verify', 15, 16)] },
    grandchild: { cursor: null, items: [command('grandchild', 'log', 'git log --oneline', 17, 18)] },
    other: { cursor: null, items: [command('other', 'unrelated', 'npm test', 12, 13)] },
  };
  const older = [
    item('job', 'u1', 'user_message', 1, 1, { text: 'Start', messageId: 'm1' }),
    command('job', 'early', 'npm test', 0, 2),
    command('job', 'test', 'npm test -- --test-name-pattern=timeline', 3, 5),
    command('job', 'status', 'git status', 6, 7),
    command('job', 'other-cmd', 'ls -la', 7, 8),
    item('job', 'a1', 'assistant_message', 9, 10, { text: 'Working', messageId: 'm0' }),
  ];
  const routes: string[] = [];
  t.mock.method(t3, 'request', async (route: string) => {
    routes.push(route);
    if (route.startsWith('/api/orchestration/shell')) return { threads, archivedThreads: archived, projects: [] };
    const recent = route.match(/^\/api\/orchestration\/threads\/([^/]+)\/bounded$/);
    if (recent) { const page = bounded[recent[1]]; return { historyCursor: page.cursor, hasMoreHistory: page.cursor !== null, projection: { turnItems: page.items } }; }
    if (route === '/api/orchestration/threads/job/history?cursor=older&view=activity') return { items: older.map(entry => ({ sourceThreadId: 'job', item: entry })), nextCursor: null, hasMoreHistory: false };
    throw new Error(`Unexpected T3 route ${route}`);
  });
  const job = { id: 'job-1', threadId: 'job', createdAt: at(1), completedAt: at(60) } as Job;
  store.record('thread.needs_input', 'asks', { requestId: 'q1', threadId: 'job' }, job.id, at(20));
  store.record('thread.needs_input', 'asks again', { requestId: 'q1', threadId: 'job' }, job.id, at(21));
  store.record('thread.input_resolved', 'answered', { requestId: 'q1', threadId: 'job' }, job.id, at(25));
  store.record('thread.needs_input', 'never answered', { requestId: 'q2', threadId: 'job' }, job.id, at(58));
  store.record('job.phase', 'implement', { phase: 'implement' }, job.id, at(3));
  store.record('job.phase', 'merge', { phase: 'merge' }, job.id, at(31));
  store.record('thread.needs_input', 'another run', { requestId: 'q3', threadId: 'other' }, 'job-2', at(10));
  return { t3, store, job, routes };
}

test('collectTimeline reads every interval of the job thread and its subagents, tagged and clipped', async t => {
  const f = fixture(t);
  const intervals = await collectTimeline(f.t3, f.store, f.job, { test: ['^make verify$'], build: ['^npm test -- --test-name-pattern'] });
  const row = (i: { kind: string; start: string; end: string; label?: string; phase: string; threadId: string }) =>
    [i.threadId, i.kind, i.start.slice(11, 19), i.end.slice(11, 19), i.label ?? '', i.phase];
  assert.deepEqual(intervals.map(row), [
    ['job', 'agent', '10:01:00', '10:10:00', '', 'unmarked'],
    ['job', 'local-test', '10:01:00', '10:02:00', 'npm test', 'unmarked'],
    ['job', 'local-build', '10:03:00', '10:05:00', 'npm test -- --test-name-pattern=timeline', 'implement'],
    ['job', 'git', '10:06:00', '10:07:00', 'git status', 'implement'],
    ['job', 'command', '10:07:00', '10:08:00', 'ls -la', 'implement'],
    ['child', 'agent', '10:12:00', '10:16:00', '', 'implement'],
    ['child', 'local-build', '10:12:00', '10:14:00', 'npm run build', 'implement'],
    ['child', 'local-test', '10:15:00', '10:16:00', 'make verify', 'implement'],
    ['grandchild', 'agent', '10:17:00', '10:18:00', '', 'implement'],
    ['grandchild', 'git', '10:17:00', '10:18:00', 'git log --oneline', 'implement'],
    ['job', 'awaiting-human', '10:20:00', '10:25:00', '', 'implement'],
    ['job', 'agent', '10:30:00', '11:00:00', '', 'implement'],
    ['job', 'github-cli', '10:32:00', '10:34:00', 'cd /repo && gh pr checks 12', 'merge'],
    ['job', 'tool', '10:35:00', '10:36:00', 'kanvil', 'merge'],
    ['job', 'local-build', '10:55:00', '11:00:00', 'npx tsc --noEmit', 'merge'],
    ['job', 'awaiting-human', '10:58:00', '11:00:00', '', 'merge'],
  ]);
  assert.ok(!f.routes.some(route => route.includes('/other/')), 'threads outside the job are not read');
});

test('project timing patterns must be valid regular expressions', () => {
  const budget = { reservePercent: 0, minRemainingPercent: 0 };
  const config = (timing: unknown) => ({ enabled: false, pollSeconds: 60, idleMinutes: 30, maxWaitingPRs: null,
    models: [{ id: 'sol', name: 'Sol', model: { instanceId: 'codex', model: 'fixture-sol' } }],
    quota: { maxAgeSeconds: 300, claude: { fiveHour: budget, weekly: budget, fable: budget }, codex: { weekly: budget } },
    runtimeMode: 'full-access', stateDir: '/tmp/state', t3: { url: 'http://127.0.0.1:3773', credentialFile: '/tmp/unused' },
    tracker: { kind: 'kanvil', url: 'https://kanvil.example.test', workspaceId: 'workspace' },
    discovery: { promptFile: '/tmp/prompt', emptyCooldownHours: 24 }, factorySkill: '/tmp/skill',
    projects: [{ name: 'Fixture', key: 'FIX', enabled: true, trackerProjectId: 'FIX', runtimeProjectId: 'FIX', repoPath: '/tmp', githubRepo: 'fixture/FIX', baseBranch: 'main', readyStatuses: ['todo'], doneStatuses: ['done'], timing }],
  });
  assert.deepEqual(configSchema.parse(config({ test: ['^make check$'] })).projects[0].timing, { test: ['^make check$'] });
  assert.throws(() => configSchema.parse(config({ build: ['npm run (build'] })), /Invalid regular expression/);
});
