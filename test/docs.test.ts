import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import { configSchema } from '../src/config.ts';

const root = join(import.meta.dirname, '..');
const prose = (file: string) => readFileSync(file, 'utf8').replace(/^(`{3,}|~{3,}).*?^\1/gms, '');

// GitHub's heading anchors: link text only, lower case, punctuation dropped, spaces to hyphens, repeats numbered.
function anchors(file: string) {
  const seen = new Map<string, number>();
  return new Set([...prose(file).matchAll(/^#{1,6} +(.+?) *$/gm)].map(([, heading]) => {
    const slug = heading.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').toLowerCase().replace(/[^\p{L}\p{N}\p{M}_ -]/gu, '').replaceAll(' ', '-');
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    return count ? `${slug}-${count}` : slug;
  }));
}

test('every relative link in the docs reaches a file and a heading that exist', () => {
  const files = globSync(['*.md', 'docs/*.md'], { cwd: root }), broken: string[] = [];
  let anchored = 0;
  for (const file of files) {
    const path = join(root, file);
    for (const [, target] of prose(path).replace(/`[^`\n]*`(?!\])/g, '').matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z][a-z\d+.-]*:/i.test(target)) continue;
      const [to, anchor] = target.split('#'), linked = to ? resolve(dirname(path), decodeURIComponent(to)) : path;
      if (anchor) anchored++;
      if (!existsSync(linked) || anchor && !anchors(linked).has(anchor)) broken.push(`${file}: ${target}`);
    }
  }
  assert.ok(anchored > 0, 'no heading link was checked');
  assert.deepEqual(broken, []);
});

test('every test file the docs name exists', () => {
  const named = globSync(['*.md', 'docs/*.md'], { cwd: root }).flatMap(file =>
    [...readFileSync(join(root, file), 'utf8').matchAll(/(?<![\w./-])test\/[\w.*/-]+\.(?:[cm]?[jt]s|html|jsonc)\b/g)].map(([path]) => ({ file, path })));
  assert.ok(named.length > 0, 'no test file was checked');
  assert.deepEqual(named.filter(({ path }) => !globSync(path, { cwd: root }).length), []);
});

type Schema = { properties?: Record<string, Schema>; items?: Schema; anyOf?: Schema[] };
const keys = ({ properties = {}, items, anyOf = [] }: Schema): string[] =>
  [...Object.entries(properties).flatMap(([key, value]) => [key, ...keys(value)]), ...[...items ? [items] : [], ...anyOf].flatMap(keys)];

test('the example configuration shows every setting, and each one it comments out is valid', () => {
  const example = readFileSync(join(root, 'config.example.jsonc'), 'utf8'), lines = example.split('\n'), commented = /^(\s*)\/\/ (?="\w+": .*,$)/;
  // Accepted so that old files still load, then discarded.
  const retired = ['readyLabel', 'sensitivePaths'];
  const settings = new Set(keys(z.toJSONSchema(configSchema, { io: 'input' }) as Schema));
  assert.deepEqual([...settings].filter(key => !retired.includes(key) && !example.includes(`"${key}"`)), []);
  const check = (text: string) => { const errors: ParseError[] = [], value = parse(text, errors, { allowTrailingComma: true }); assert.deepEqual(errors, []); configSchema.parse(value); };
  const saved = process.env.COWTAIL_TOKEN;
  try {
    delete process.env.COWTAIL_TOKEN;
    check(example);
    lines.forEach((line, i) => {
      const key = commented.test(line) && line.match(/"(\w+)"/)![1];
      if (!key) return;
      if (key === 'cowtail') process.env.COWTAIL_TOKEN = 'cts_example'; else delete process.env.COWTAIL_TOKEN;
      // An inbox needs its project's scopes, which are commented out too.
      const text = lines.map((other, j) => j === i || key === 'inbox' && other.includes('// "scopes"') ? other.replace(commented, '$1') : other).join('\n');
      assert.doesNotThrow(() => check(text), line.trim());
    });
  } finally { if (saved === undefined) delete process.env.COWTAIL_TOKEN; else process.env.COWTAIL_TOKEN = saved; }
});
