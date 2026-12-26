import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repository = join(import.meta.dirname, '..');

// The script writes beside itself, so each test runs a copy in a tree with the installed packages and its own brand glyphs.
function vendorTree(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'forge-vendor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const glyphs = join(root, 'node_modules/@lobehub/icons-static-svg/icons'), primitives = join(root, 'web/ui/primitives.js');
  for (const dir of [glyphs, join(root, 'scripts'), join(root, 'web/ui')]) mkdirSync(dir, { recursive: true });
  for (const name of ['preact', '@preact', 'htm', '@primer']) symlinkSync(join(repository, 'node_modules', name), join(root, 'node_modules', name));
  for (const name of ['claude', 'openai', 'antigravity']) writeFileSync(join(glyphs, `${name}.svg`), '<svg><path d="M0 0h1"></path><path fill="red" d="M5 5h1"></path></svg>');
  cpSync(join(repository, 'scripts/vendor-web.ts'), join(root, 'scripts/vendor-web.ts'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(primitives, 'import { ICONS } from "../vendor/icons.js?v=old";\n');
  return { root, primitives, vendor: (...args: string[]) => execFileSync(process.execPath, [join(root, 'scripts/vendor-web.ts'), ...args], { encoding: 'utf8', stdio: 'pipe' }) };
}

test('a brand glyph drawn as several paths keeps all of them', async t => {
  const { root, vendor } = vendorTree(t);
  vendor();
  assert.equal((await import(join(root, 'web/vendor/icons.js'))).ICONS.claude.d, 'M0 0h1M5 5h1');
});

test('vendoring stops when primitives.js no longer imports the glyphs', t => {
  const { primitives, vendor } = vendorTree(t);
  writeFileSync(primitives, 'import { ICONS } from "./icons.js";\n');
  assert.throws(() => vendor(), /web\/ui\/primitives\.js does not import/);
});

test('the vendor check names each file that differs from the installed packages and writes nothing', t => {
  const { root, primitives, vendor } = vendorTree(t);
  vendor();
  vendor('--check');
  const preact = join(root, 'web/vendor/preact.js'), stale = 'import { ICONS } from "../vendor/icons.js?v=old";\n';
  appendFileSync(preact, '// edited\n');
  writeFileSync(join(root, 'web/vendor/removed.js'), '');
  writeFileSync(primitives, stale);
  assert.throws(() => vendor('--check'), (error: { stderr: string }) => {
    for (const file of ['web/vendor/preact.js', 'web/vendor/removed.js', 'web/ui/primitives.js']) assert.match(error.stderr, new RegExp(file));
    assert.doesNotMatch(error.stderr, /htm\.js/);
    return true;
  });
  assert.equal(readFileSync(primitives, 'utf8'), stale);
  assert.match(readFileSync(preact, 'utf8'), /edited/);
});
