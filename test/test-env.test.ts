import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createTempGitRepo, createTestConfig, installFakeGh, installTestConfig, onCleanup, setEnv } from './test-env.ts';

// A leak from one test only shows as a wrong result in another, so the cleanup every fixture relies on is checked here.
test('a fixture closes newest first and restores the environment and disk even when one cleanup step throws', async t => {
  setEnv(t, 'FORGE_CONFIG', undefined);
  const path = process.env.PATH, hooks: (() => Promise<void>)[] = [], order: string[] = [];
  const fixture = { after: (hook: () => Promise<void>) => hooks.push(hook) } as unknown as TestContext;
  const { dir, repo } = createTempGitRepo(fixture);
  installFakeGh(fixture, dir);
  installTestConfig(fixture, dir, createTestConfig(dir, repo));
  onCleanup(fixture, () => order.push(`store closes, directory ${existsSync(dir) ? 'present' : 'gone'}`));
  onCleanup(fixture, () => { order.push('service stops'); throw new Error('stop failed'); });
  assert.notEqual(process.env.PATH, path); assert.ok(process.env.FORGE_CONFIG);
  assert.equal(hooks.length, 1);
  await assert.rejects(hooks[0](), /stop failed/, 'the failure is still reported');
  assert.deepEqual(order, ['service stops', 'store closes, directory present']);
  assert.deepEqual([existsSync(dir), process.env.PATH, 'FORGE_CONFIG' in process.env], [false, path, false]);
});
