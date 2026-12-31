import test from 'node:test';
import assert from 'node:assert/strict';
import { createProjectIcons } from '../src/project-icons.ts';
import type { RuntimeProjectIcon } from '../src/runtime.ts';

const MINUTE = 60_000;
const project = (name: string) => ({ name, trackerProjectId: `tracker-${name}`, runtimeProjectId: name });
const png = (body: string): RuntimeProjectIcon => ({ title: 'Fixture', image: { type: 'image/png', body: Buffer.from(body) } });
const text = (icon: { body: Buffer } | undefined) => icon?.body.toString();

test('icons are read together, kept for ten minutes, and survive a failed read that is retried after one', async () => {
  let now = 0;
  const reads: string[][] = [], answers = [async () => new Map([['a', png('one')], ['b', png('two')]]), async () => { throw new Error('T3 is away'); }, async () => new Map([['a', png('new')]])];
  const icon = createProjectIcons(() => [project('a'), project('b')], ids => { reads.push(ids); return answers[reads.length - 1](); }, () => now);
  // An old icon answers while its replacement is read, so the read shows on the request after it.
  const refreshed = async () => { await icon('tracker-a'); await new Promise(resolve => setImmediate(resolve)); return text(await icon('tracker-a')); };
  assert.deepEqual((await Promise.all([icon('tracker-a'), icon('tracker-b')])).map(text), ['one', 'two']);
  now = 10 * MINUTE - 1;
  assert.equal(await refreshed(), 'one');
  assert.deepEqual(reads, [['a', 'b']], 'one read serves every project until the icons are old');
  now = 10 * MINUTE;
  assert.equal(await refreshed(), 'one', 'a failed read keeps the last icon');
  now = 11 * MINUTE - 1;
  assert.equal(await refreshed(), 'one');
  assert.equal(reads.length, 2, 'a failed read is not repeated at once');
  now = 11 * MINUTE;
  assert.equal(await refreshed(), 'new');
});

test('a project added in Settings gets its icon without waiting for the others to age', async () => {
  const projects = [project('a')];
  const icon = createProjectIcons(() => projects, async ids => new Map(ids.map(id => [id, png(id)])), () => 0);
  await icon('tracker-a');
  projects.push(project('b'));
  assert.equal(text(await icon('tracker-b')), 'b');
});

test('a project without an image is drawn from its name or the letters, colour, emoji or symbol picked in the runtime', async () => {
  const drawn = async (name: string, icon?: RuntimeProjectIcon) => text(await createProjectIcons(() => [project(name)], async () => new Map(icon && [[name, icon]]), () => 0)(`tracker-${name}`))!;
  const letters = (svg: string) => svg.match(/>([^<]*)<\/text>/)?.[1];
  assert.equal(letters(await drawn('Xenon .github')), 'XG');
  assert.equal(letters(await drawn('home-k8s')), 'HK');
  assert.equal(letters(await drawn('...')), 'PR', 'a name without letters still draws');
  const picked = await drawn('Fixture', { title: 'Fixture', text: '<b', color: 'teal' });
  assert.equal(letters(picked), '&#60;b', 'picked letters cannot add markup');
  assert.match(picked, /fill="#0f766e"/);
  assert.equal(letters(await drawn('Fixture', { title: 'Fixture', emoji: '🚀' })), '🚀');
  const symbol = (name: string) => drawn('Fixture', { title: 'Fixture', symbol: name, color: 'teal' });
  const house = await symbol('house');
  assert.match(house, /#0f766e/);
  assert.match(house, /<path/);
  assert.equal(letters(house), undefined, 'a symbol replaces the initials');
  assert.equal(await symbol('home'), house, 'a name Lucide has retired draws its replacement');
  for (const unknown of ['no-such-symbol', 'constructor']) assert.equal(letters(await symbol(unknown)), 'FE', unknown);
});
