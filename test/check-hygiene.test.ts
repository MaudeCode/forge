import test from 'node:test';
import assert from 'node:assert/strict';
import { importProblems, timerProblems } from '../scripts/check-hygiene.ts';

const races = {
  'on one line': 'await Promise.race([work, delay(50)]);',
  'over several lines': 'await Promise\n  .race([\n    work,\n    delay(50).then(() => { throw new Error("slow"); }),\n  ]);',
};
for (const [name, source] of Object.entries(races)) test(`a test may not race its result against a timer: ${name}`, () => {
  assert.match(timerProblems('test/a.test.ts', source).join('\n'), /^test\/a\.test\.ts:1 races its result against a timer/);
});

const sleeps = {
  'a promise around setTimeout': 'await new Promise(resolve => setTimeout(resolve, 50));',
  'a promise around setTimeout, over several lines': 'await new Promise(next => {\n  window.setTimeout(() => {\n    next();\n  }, 50);\n});',
  'a resolver handed to setTimeout': 'const held = Promise.withResolvers();\nsetTimeout(held.resolve, 50);',
  'the promise form of setTimeout': "import { setTimeout as pause } from 'node:timers/promises';",
  'waitForTimeout': 'await page.waitForTimeout(50);',
};
for (const [name, source] of Object.entries(sleeps)) test(`a test may not sleep for a fixed time: ${name}`, () => {
  assert.match(timerProblems('test/browser/a.mjs', source).join('\n'), /^test\/browser\/a\.mjs:\d sleeps for a fixed time/);
});

test('fake timers, a race between held work, and a callback on a timer are allowed', () => {
  assert.deepEqual(timerProblems('test/a.test.ts', `
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await Promise.race([started.promise, once(t.signal, 'abort')]);
    await new Promise(resolve => setImmediate(resolve));
    server.on('request', request => setTimeout(() => request.socket.destroy(), 50));
  `), []);
});

test('the shared fixture waits may poll on a timer but not race one', () => {
  assert.deepEqual(timerProblems('test/browser/search.js', sleeps['a promise around setTimeout']), []);
  assert.equal(timerProblems('test/browser/search.js', races['on one line']).length, 1);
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
