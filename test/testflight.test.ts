import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { plan, record } from '../scripts/testflight.ts';
import { createTempGitRepo, git } from './test-env.ts';

function fixture(t: TestContext) {
  const { repo } = createTempGitRepo(t);
  const commit = (files: Record<string, string | null>) => {
    for (const [file, contents] of Object.entries(files)) {
      if (contents === null) rmSync(join(repo, file));
      else {
        mkdirSync(dirname(join(repo, file)), { recursive: true });
        writeFileSync(join(repo, file), contents);
      }
    }
    git(repo, 'add', '-A');
    git(repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
    return git(repo, 'rev-parse', 'HEAD');
  };
  const legacy = commit({ 'ios/Factory/App.swift': 'app', 'ios/Factory/icon.png': 'icon' });
  const env = (sha: string) => ({
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: git(repo, 'rev-parse', 'HEAD'),
    GITHUB_RUN_ATTEMPT: '1', GITHUB_SERVER_URL: 'https://example.test', GITHUB_REPOSITORY: 'example/app',
    GITHUB_RUN_ID: '27', CANDIDATE: sha, LEGACY_SHA: legacy, VERSION: '1.2.3', NOTES: 'Try the new icon.',
  });
  const deployments: { id: number, sha: string, environment: string, task: string, payload: object }[] = [];
  const statuses = new Map<number, object[]>();
  const runs: { id: number, head_sha: string, head_branch: string, event: string }[] = [];
  const api = async (method: string, path: string, body?: object) => {
    const url = new URL(path, 'https://example.test');
    if (method === 'GET' && url.pathname === '/deployments') {
      return { status: 200, data: deployments.filter(row => row.task === url.searchParams.get('task') && row.environment === url.searchParams.get('environment')) };
    }
    if (method === 'POST' && path === '/deployments') {
      const { ref, environment, task, payload } = body as { ref: string } & typeof deployments[number];
      const row = { id: deployments.length + 1, sha: ref, environment, task, payload };
      deployments.unshift(row);
      statuses.set(row.id, []);
      return { status: 201, data: row };
    }
    const id = Number(/^\/deployments\/(\d+)\/statuses/.exec(path)?.[1]);
    const history = statuses.get(id);
    if (history && method === 'GET') return { status: 200, data: history };
    if (history && method === 'POST' && body) {
      history.unshift(body);
      return { status: 201, data: body };
    }
    if (method === 'GET' && url.pathname === '/actions/workflows/ci.yml/runs') return { status: 200, data: { workflow_runs: runs } };
    if (method === 'GET' && url.pathname === '/actions/runs/7/jobs')
      return { status: 200, data: { jobs: ['ios / plan', 'ios / package', 'ios / build'].map(name => ({ name, conclusion: 'success' })) } };
    throw new Error(`Unexpected ${method} ${path}`);
  };
  return { repo, commit, legacy, api, env, runs, deployments, select: (sha: string) => plan(api, repo, env(sha)) };
}

test('server and test commits skip Apple while deletion of a packaged asset reaches it', async t => {
  const { commit, select } = fixture(t);
  for (const file of ['src/web.ts', 'ios/HostedTests/Example.swift']) {
    assert.equal((await select(commit({ [file]: 'changed' }))).changed, false, file);
  }
  assert.equal((await select(commit({ 'ios/Factory/icon.png': null }))).changed, true);
});

test('a mixed change survives a server tag and incomplete receipt until a processed retry', async t => {
  const { repo, api, env, commit, select, deployments } = fixture(t);
  const sha = commit({ 'ios/Factory/App.swift': 'new', 'src/web.ts': 'new' });
  git(repo, '-c', 'tag.gpgsign=false', 'tag', 'v9.9.9');
  const later = commit({ 'src/web.ts': 'later' });
  const candidate = await select(sha);
  assert.equal(candidate.changed, true);
  const processed = { ...env(sha), PLANNED: '1', NUMBER: '4', BUILD_ID: 'apple-id', FINGERPRINT: candidate.fingerprint };
  const interrupted: typeof api = async (method, path, body) =>
    path.endsWith('/statuses') ? { status: 503, data: {} } : api(method, path, body);
  await assert.rejects(record(interrupted, processed), /confirm the TestFlight receipt/);
  assert.equal((await select(sha)).changed, true);
  await record(api, { ...processed, GITHUB_RUN_ATTEMPT: '2', PLANNED: '2' });
  assert.equal(deployments[0].sha, sha);
  assert.deepEqual(deployments[0].payload, {
    version: '1.2.3', number: '4', buildId: 'apple-id', fingerprint: candidate.fingerprint,
    run: 'https://example.test/example/app/actions/runs/27/attempts/2',
  });
  assert.equal((await select(later)).changed, false);
});

test('a queued older dispatch and a stale partial retry cannot replace the latest build', async t => {
  const { api, env, commit, select, legacy, deployments } = fixture(t);
  const sha = commit({ 'ios/Factory/App.swift': 'next' });
  const { fingerprint } = await select(sha);
  await record(api, { ...env(sha), PLANNED: '1', NUMBER: '2', BUILD_ID: 'processed', FINGERPRINT: fingerprint });
  await assert.rejects(select(legacy), /predates/);
  await assert.rejects(record(api, { ...env(legacy), PLANNED: '1', GITHUB_RUN_ATTEMPT: '2' }), /Re-run all jobs/);
  assert.equal(deployments.length, 1);
});

test('only native proof for the requested main commit permits reuse', async t => {
  const { commit, select, runs } = fixture(t);
  const sha = commit({ 'ios/Factory/App.swift': 'next' });
  const head = commit({ 'src/server.ts': 'later' });
  await assert.rejects(select('a'.repeat(40)), /not on main/);
  runs.push({ id: 7, head_sha: head, head_branch: 'main', event: 'push' });
  assert.equal((await select(sha)).verified, false);
  runs[0].head_sha = sha;
  assert.equal((await select(sha)).verified, true);
});
