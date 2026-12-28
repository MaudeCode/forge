import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createTempDir } from './test-env.ts';
import { importProblems, fixtureProblems } from '../scripts/check-hygiene.ts';

test('browser syntax is checked as JavaScript modules without evaluating them', t => {
  const dir = createTempDir(t);
  const paths = ['throw new Error("must not execute"); await import("./missing.js")',
    'const n: number = 1', 'let x; let x', 'export { missing }'].map((source, index) => {
    const path = join(dir, `fixture${index}.mjs`);
    writeFileSync(path, source);
    return path;
  });
  const run = spawnSync(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-e', `
    import { syntaxProblems } from './scripts/check-hygiene.ts';
    for (const path of process.argv.slice(1)) console.log(JSON.stringify(await syntaxProblems(path)));
  `, ...paths], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trim().split('\n');
  assert.equal(lines.length, paths.length);
  assert.equal(lines[0], '[]');
  for (const [index, error] of lines.entries()) if (index) assert.match(error, new RegExp(`fixture${index}.mjs:1`));
});

const races = {
  'on one line': 'await Promise.race([work, delay(50)]);',
  'over several lines': 'await Promise\n  .race([\n    work,\n    delay(50).then(() => { throw new Error("slow"); }),\n  ]);',
};
for (const [name, source] of Object.entries(races)) test(`a test may not race its result against a timer: ${name}`, () => {
  assert.match(fixtureProblems('test/a.test.ts', source).join('\n'), /^test\/a\.test\.ts:1 races its result against a timer/);
});

const sleeps = {
  'a promise around setTimeout': 'await new Promise(resolve => setTimeout(resolve, 50));',
  'a promise around setTimeout, over several lines': 'await new Promise(next => {\n  window.setTimeout(() => {\n    next();\n  }, 50);\n});',
  'a resolver handed to setTimeout': 'const held = Promise.withResolvers();\nsetTimeout(held.resolve, 50);',
  'the promise form of setTimeout': "import { setTimeout as pause } from 'node:timers/promises';",
  'waitForTimeout': 'await page.waitForTimeout(50);',
};
for (const [name, source] of Object.entries(sleeps)) test(`a test may not sleep for a fixed time: ${name}`, () => {
  assert.match(fixtureProblems('test/browser/a.mjs', source).join('\n'), /^test\/browser\/a\.mjs:\d sleeps for a fixed time/);
});

test('fake timers, a race between held work, and a callback on a timer are allowed', () => {
  assert.deepEqual(fixtureProblems('test/a.test.ts', `
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await Promise.race([started.promise, once(t.signal, 'abort')]);
    await new Promise(resolve => setImmediate(resolve));
    server.on('request', request => setTimeout(() => request.socket.destroy(), 50));
  `), []);
});

test('the shared fixture waits may poll on a timer but not race one', () => {
  assert.deepEqual(fixtureProblems('test/browser/search.js', sleeps['a promise around setTimeout']), []);
  assert.equal(fixtureProblems('test/browser/search.js', races['on one line']).length, 1);
});

test('rail action assertions need more than the Back flag', () => {
  const check = 'assert.deepEqual(await page.evaluate(() => railItems.map(a => a.name)), ["Open"]);';
  const back = 'await page.waitForFunction(() => window.railBack);';
  assert.match(fixtureProblems('test/browser/a.mjs', back + check).join('\n'), /rail actions/);
  assert.deepEqual(fixtureProblems('test/browser/a.mjs', back + 'assert.ok(await page.evaluate(() => window.railBack));'), []);
  assert.deepEqual(fixtureProblems('test/browser/a.mjs', 'await page.waitForFunction(() => window.railBack && railItems.length);' + check), []);
});

test('browser JavaScript may import only files that are there', () => {
  const files = ['web/lib/store.js', 'web/vendor/icons.js', 'test/browser/search.js'];
  const missing = (path: string, source: string) => importProblems(path, source, target => files.includes(target)).map(problem => /imports (\S+),/.exec(problem)![1]);
  assert.deepEqual(missing('web/ui/data.js', `
    import { ICONS } from "../vendor/icons.js?v=1";
    import { gone } from "../lib/gone.js";
    export { also } from "./also.js";
    import { h } from "preact";
    const view = () => import("../views/View.js");
  `), ['../lib/gone.js', './also.js', 'preact', '../views/View.js']);
  assert.deepEqual(missing('ios/Factory/FactoryRail.js', `
    await import(new URL("/lib/store.js", location.origin).href);
    await import(new URL("/lib/router.js", location.origin).href);
  `), ['/lib/router.js']);
  assert.deepEqual(missing('test/browser/a.mjs', `
    import assert from "node:assert/strict";
    await import("/test/browser/search.js");
    await import(path);
  `), []);
});

test('a fixture must keep the port it hands to a server bound', () => {
  const probe = `listener.listen(0, '127.0.0.1', () => {
    const port = listener.address().port;
    listener.close(() => resolve(port));
  });`;
  assert.match(fixtureProblems('test/a.test.ts', probe).join('\n'), /releases a probed port/);
  assert.deepEqual(fixtureProblems('test/a.test.ts', `
    listener.listen(0, '127.0.0.1', () => resolve(listener.address().port));
    t.after(() => listener.close());
  `), []);
});
