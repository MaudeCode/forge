// Forge's app watermark is the last processed build, independent of server releases.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { z } from 'zod';

const { github, parseVersion, passedChecks } = createRequire(import.meta.url)('@maudecode/ci/lib/release.js');
const task = 'forge-testflight';
const environment = 'testflight';
type Api = (method: string, path: string, body?: object) => Promise<{ status: number, data: unknown, next?: string }>;

const deploymentList = z.array(z.object({ id: z.number(), task: z.string(), environment: z.string(), sha: z.string().regex(/^[a-f0-9]{40}$/) }));
const statusList = z.array(z.object({ state: z.string() }));

async function lastPublished(api: Api) {
  // Automatic environment deployments point at the dispatch head. Only our
  // dedicated task records the selected SHA. A later inactive status is normal.
  let path: string | undefined = `/deployments?task=${task}&environment=${environment}&per_page=100`;
  while (path) {
    const page = await api('GET', path);
    if (page.status !== 200) throw new Error(`Reading TestFlight history failed (HTTP ${page.status})`);
    for (const deployment of deploymentList.parse(page.data)) {
      if (deployment.task !== task || deployment.environment !== environment) continue;
      const statuses = await api('GET', `/deployments/${deployment.id}/statuses?per_page=100`);
      if (statuses.status !== 200) throw new Error(`Reading TestFlight statuses failed (HTTP ${statuses.status})`);
      if (!statusList.parse(statuses.data).some(status => status.state === 'success')) continue;
      return deployment.sha;
    }
    path = page.next;
  }
}

export async function plan(api: Api, root: string, env: NodeJS.ProcessEnv) {
  const { CANDIDATE: sha, VERSION: version, NOTES: notes, GITHUB_SHA: head } = env;
  if (env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch')
    throw new Error('Dispatch TestFlight from main');
  if (!version || parseVersion('v' + version)?.prerelease.length !== 0) throw new Error('Supply a marketing version like 1.2.3');
  if (!notes?.trim() || notes.length > 4000) throw new Error('Supply What to Test (1–4000 characters)');
  if (!sha || !/^[a-f0-9]{40}$/.test(sha) || !head) throw new Error('Supply a full commit SHA');
  const history = execFileSync('git', ['rev-list', '--first-parent', head], { cwd: root, encoding: 'utf8', maxBuffer: 32 << 20 }).split('\n');
  const index = history.indexOf(sha);
  if (index === -1) throw new Error('The candidate is not on main at dispatch');
  const previous = await lastPublished(api) ?? env.LEGACY_SHA;
  if (!previous || history.indexOf(previous) < index) throw new Error('Candidate predates or diverges from the latest TestFlight build');
  const inputs = (commit: string) => execFileSync(join(import.meta.dirname, '../ios/release-inputs'), [commit], { cwd: root, encoding: 'utf8' }).trim();
  const fingerprint = inputs(sha);
  const changed = fingerprint !== inputs(previous);
  let verified = false;
  if (changed) {
    // A green routed CI Gate can skip native tests entirely.
    const checks = ['plan', 'package', 'build'].map(name => ({ workflow: 'ci.yml', job: 'ios / ' + name }));
    const { passed } = await passedChecks(api, { sha, defaultBranch: 'main', checks });
    verified = checks.every(({ job }) => passed['ci.yml: ' + job] === true);
  }
  console.log(`TestFlight ${previous} → ${sha}: ${changed ? 'publish' : 'unchanged'}`);
  return { sha, changed, verified, fingerprint, attempt: env.GITHUB_RUN_ATTEMPT };
}

export async function record(api: Api, env: NodeJS.ProcessEnv) {
  const { CANDIDATE: sha, VERSION: version, NUMBER: number, BUILD_ID: buildId, FINGERPRINT: fingerprint } = env;
  if (!env.PLANNED || env.PLANNED !== env.GITHUB_RUN_ATTEMPT) throw new Error('Re-run all jobs to refresh the TestFlight baseline');
  if (!sha || !version || !number || !buildId || !fingerprint) throw new Error('Missing processed TestFlight build details');
  const run = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.PLANNED}`;
  const created = await api('POST', '/deployments', {
    ref: sha, task, environment, auto_merge: false, required_contexts: [],
    description: `Forge ${version} (${number})`, payload: { version, number, buildId, fingerprint, run },
  });
  if (created.status !== 201) throw new Error(`Failed to record the selected TestFlight commit (HTTP ${created.status})`);
  const { id } = z.object({ id: z.number(), sha: z.literal(sha) }).parse(created.data);
  const status = await api('POST', `/deployments/${id}/statuses`, { state: 'success', log_url: run, auto_inactive: false });
  if (status.status !== 201) throw new Error('Failed to confirm the TestFlight receipt');
  console.log(`Recorded Forge ${version} (${number}), Apple build ${buildId} at ${sha}`);
}

if (import.meta.main) {
  const env = process.env;
  const api = github({ token: env.GH_TOKEN, repository: env.GITHUB_REPOSITORY, apiUrl: env.GITHUB_API_URL });
  if (process.argv[2] === 'record') await record(api, env);
  else if (process.argv[2] === 'plan') {
    const outputs = await plan(api, process.cwd(), env);
    for (const [key, value] of Object.entries(outputs)) appendFileSync(env.GITHUB_OUTPUT!, `${key}=${value}\n`);
  } else throw new Error('Expected plan or record');
}
