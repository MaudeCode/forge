import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { parse } from 'yaml';

type Job = { environment?: string, steps?: { uses?: string, env?: Record<string, string>, run?: string }[], needs?: string | string[] };
const workflow = (name: string): { jobs: Record<string, Job>, concurrency: { group: string, 'cancel-in-progress': boolean } } =>
  parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
const { select } = createRequire(import.meta.url)('@maudecode/ci/lib/suites.js');
const config = JSON.parse(readFileSync(new URL('../.github/ci-suites.json', import.meta.url), 'utf8'));

test('a pull request waits for a Mac only when it changes what the iOS build uses', () => {
  for (const path of ['ios/HostedTests/Recovery.swift', 'ios/FactoryCore/Package.swift', 'ios/Factory/FactoryRail.js',
    'design/Factory.icon/icon.json', '.github/ui-tests.json', 'unrouted']) {
    assert(select(config, [path]).selected.includes('ios'), path);
  }
  for (const path of ['web/ui/controls.js', 'test/browser/ticket.js', 'package-lock.json']) {
    assert.deepEqual(select(config, [path]).selected, ['core', 'browser'], path);
  }
  for (const path of ['src/web.ts', 'src/store-types.ts', 'scripts/check-dashboard.mjs', 'test/parity/start.json', 'test/fixtures/native-screen-v1.json']) {
    assert.deepEqual(select(config, [path]).selected, ['core'], path);
  }
});

test('a native-only edit pays for its suite and a mixed edit retains every consumer', () => {
  for (const path of ['ios/HostedTests/Recovery.swift', 'ios/FactoryUITests/Links.swift', 'ios/Factory/View.swift']) {
    assert.deepEqual(select(config, [path]).selected, ['ios'], path);
    assert.deepEqual(new Set(select(config, [path, 'src/store.ts']).selected), new Set(['core', 'ios']));
  }
  for (const path of ['ios/FactoryCore/Sources/FactoryCore/Dashboard.swift', 'ios/release-inputs']) {
    assert.deepEqual(new Set(select(config, [path]).selected), new Set(['core', 'ios']));
  }
});

test('Apple failure on a mixed commit cannot block the server tag', () => {
  const { jobs } = workflow('release');
  const tag = Object.values(jobs).find(job => job.steps?.some(step => step.uses?.startsWith('MaudeCode/.github/actions/release-tag@')));
  assert.ok(tag, 'server release must reach the tag action');
  const dependencies = new Set([tag]);
  for (const job of dependencies) {
    for (const id of [job.needs ?? []].flat()) dependencies.add(jobs[id]);
  }
  for (const job of dependencies) {
    assert.ok(!job.steps?.some(step => step.uses?.startsWith('MaudeCode/.github/actions/ios-publish@')),
      'a failed TestFlight upload is upstream of the server tag');
  }
});

test('concurrent TestFlight versions serialize independently of a server release', () => {
  const { concurrency, jobs } = workflow('testflight');
  assert.ok(concurrency.group && !concurrency.group.includes('${{'), 'every SHA and version needs the same publication lock');
  assert.equal(concurrency['cancel-in-progress'], false);
  assert.notEqual(concurrency.group, workflow('release').concurrency.group);
  const publisher = Object.values(jobs).find(job => job.environment === 'testflight');
  const guard = publisher?.steps?.find(step => step.env?.PLANNED)?.run;
  assert.ok(guard);
  const attempt = (planned: string) => execFileSync('/bin/bash', ['-ec', guard], {
    env: { GITHUB_RUN_ATTEMPT: '2', PLANNED: planned, PATH: '' }, stdio: 'pipe',
  });
  attempt('2');
  assert.throws(() => attempt('1'), { status: 1 });
});
