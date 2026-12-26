import test from 'node:test';
import assert from 'node:assert/strict';
import { configSchema } from '../src/config.ts';
import { checkReproUrl, resolveReport, reproSites, linkedUrls } from '../src/triage.ts';
import { DAY, reply, fixture, MARKER, proposal, promotable, safe, pass, current, lookups, SIGN_IN } from './triage-fixture.ts';

const REPRO = { minDomainAgeDays: 180 };

test('checkReproUrl refuses each unsafe URL with its fixed reason', async () => {
  const stubs = lookups({ 'intranet.example.com': ['93.184.216.34', '10.0.0.1'], 'mapped.example.com': ['::ffff:10.0.0.1'] },
    { 'fresh.example': Date.now() - 30 * DAY, 'broken.example': new Error('RDAP 503'), 'undated.example': null });
  const cases: [string, string, string | null][] = [
    ['ftp://shop.example.com/file', 'scheme', 'shop.example.com'],
    ['https://user:secret@shop.example.com/', 'credentials', 'shop.example.com'],
    ['https://shop.example.com:8443/', 'port', 'shop.example.com'],
    ['http://93.184.216.34/', 'ip-literal', '93.184.216.34'],
    ['http://[::1]/', 'ip-literal', '[::1]'],
    ['http://localhost/', 'local-host', 'localhost'],
    ['http://printer.local/', 'local-host', 'printer.local'],
    ['https://someone.github.io/page', 'user-content-host', 'someone.github.io'],
    ['https://intranet.example.com/', 'non-public-address', 'intranet.example.com'],
    ['https://mapped.example.com/', 'non-public-address', 'mapped.example.com'],
    ['https://fresh.example/', 'domain-too-new', 'fresh.example'],
    ['https://broken.example/', 'rdap-failed', 'broken.example'],
    ['https://undated.example/', 'rdap-failed', 'undated.example'],
    ['not a url', 'invalid-url', null],
  ];
  for (const [url, reason, host] of cases) assert.deepEqual(await checkReproUrl(url, REPRO, stubs), { ok: false, host, reason }, url);
});

for (const address of ['64:ff9b:1::7f00:1', '::ffff:0:127.0.0.1', '2001::1', '2001:1f::1', '2001:2f::1', 'feff::1']) {
  test(`checkReproUrl rejects a mixed DNS answer with non-public IPv6 ${address}`, async () => {
    const host = 'shop.example.com', stubs = lookups({ [host]: ['93.184.216.34', address] });
    assert.deepEqual(await checkReproUrl(SHOP, REPRO, stubs), { ok: false, host, reason: 'non-public-address' });
  });
}

test('checkReproUrl drops the query and fragment and looks up the registrable domain', async () => {
  const stubs = lookups();
  const checked = await checkReproUrl('https://Shop.Example.co.uk/p/1?session=x#top', REPRO, stubs);
  assert.equal(checked.ok && checked.url, 'https://shop.example.co.uk/p/1');
  // A report that names the page without a scheme is read as https.
  const bare = await checkReproUrl('www.shop.example.com/cart', REPRO, lookups());
  assert.equal(bare.ok && bare.url, 'https://www.shop.example.com/cart');
  assert.deepEqual(reproSites('www.shop.example.com'), ['www.shop.example.com', 'example.com']);
  assert.deepEqual(stubs.calls, ['dns shop.example.co.uk', 'rdap example.co.uk']);
});

test('an established site passes every check with no owner-kept list, and the review sees no trust fact', async () => {
  const stubs = lookups(), checked = await checkReproUrl('https://www.homedepot.com/p/123?ref=x#y', REPRO, stubs);
  assert.ok(checked.ok);
  assert.equal(checked.url, 'https://www.homedepot.com/p/123');
  assert.deepEqual(stubs.calls, ['dns www.homedepot.com', 'rdap homedepot.com']);
  assert.deepEqual(Object.keys(checked.facts), ['host', 'registrableDomain', 'domainAgeDays']);
});

const reproConfig = (f: ReturnType<typeof fixture>, reproUrls?: Record<string, unknown>) =>
  configSchema.parse({ ...f.c, projects: f.c.projects.map((p, i) => i ? p : { ...p, inbox: { ...p.inbox, reproUrls } }) });
const urlCalls = (f: ReturnType<typeof fixture>) => f.calls().filter(call => call.stdin.startsWith('You review one URL'));
const SHOP = 'https://shop.example.com/products/42?utm=report#reviews';

test('a clear reproduction URL reaches the promoted ticket through an isolated review that never sees the report', async t => {
  const f = fixture(t), c = reproConfig(f, { enabled: true }), stubs = lookups();
  f.projects.TALIN[0] = { ...f.report, description: `It crashes on https://shop.example.com/products/42. ${MARKER}` };
  f.mode({ stdout: reply(promotable({ reproUrl: SHOP })), review: safe, urlReview: reply({ verdict: 'clear', reason: null }) });
  await pass(f, {}, c);
  assert.equal((await pass(f, { reproLookups: stubs }, c))[0].outcome, 'promoted');
  const ticket = current(f, 'TAL-100');
  assert.ok(ticket.description!.includes('## Reproduce at\n\n<https://shop.example.com/products/42>\n'), ticket.description ?? '');
  assert.ok(!ticket.description!.includes('utm=report'), 'query and fragment are removed');

  const [review] = urlCalls(f);
  assert.equal(review.argv[review.argv.indexOf('--tools') + 1], '', 'the URL review has no tools');
  assert.deepEqual(review.files, {}, 'and no snapshot');
  assert.ok(review.stdin.includes('https://shop.example.com/products/42') && !review.stdin.includes('utm=report'));
  assert.ok(!review.stdin.includes(MARKER) && !review.stdin.includes('It crashes'), 'the report never reaches the URL review');
  // The safety review checks the model-written ticket without the code-rendered URL section.
  const safety = f.calls().find(call => call.stdin.startsWith('You review a ticket'))!;
  assert.ok(!safety.stdin.includes('## Reproduce at'));
  assert.ok(safety.stdin.includes('reproducing or checking the behaviour there is normal work'), 'the review may let the ticket send its implementer to the checked site');
  assert.equal(f.calls().length, 3, 'triage, URL review and safety review');
});

// A browser's reports are about web pages: the page's site may be named, and a page that is not cleared is left out
// of the ticket rather than holding the report.
const namingSite = (fields: Record<string, unknown> = {}) => promotable({ reproUrl: SHOP, proposal: proposal({ title: 'Checkout crashes on example.com product pages' }), ...fields });
test('a questionable URL is left out of the ticket, which may still name the page\'s site', async t => {
  const f = fixture(t), c = reproConfig(f, { enabled: true });
  f.mode({ stdout: reply(namingSite()), review: safe, urlReview: reply({ verdict: 'questionable', reason: 'login-or-account-page' }) });
  await pass(f, {}, c);
  const [result] = await pass(f, { reproLookups: lookups() }, c);
  assert.deepEqual([result.outcome, result.reason], ['promoted', 'left out reproUrl: shop.example.com login-or-account-page']);
  const ticket = current(f, 'TAL-100');
  assert.equal(ticket.title, 'Checkout crashes on example.com product pages');
  assert.ok(!ticket.description!.includes('Reproduce at') && !ticket.description!.includes('shop.example.com'), ticket.description ?? '');
});

test('a URL that fails a check is left out without a URL review, but a proposal naming its site needs the owner', async t => {
  for (const [stdout, outcome] of [[promotable({ reproUrl: SHOP }), 'promoted'], [namingSite(), 'needs-owner']] as const) {
    const f = fixture(t), c = reproConfig(f, { enabled: true });
    f.mode({ stdout: reply(stdout), review: safe });
    await pass(f, {}, c);
    const [result] = await pass(f, { reproLookups: lookups({}, { 'example.com': Date.now() - 30 * DAY }) }, c);
    assert.deepEqual([result.outcome, result.reason], [outcome, `${outcome === 'promoted' ? 'left out ' : ''}reproUrl: shop.example.com domain-too-new`]);
    assert.equal(urlCalls(f).length, 0);
  }
});
test('a proposal may name a site the page\'s address links to once that site passes the page\'s checks', async t => {
  assert.deepEqual(linkedUrls(SIGN_IN), ['https://maker.example.org/api/ticket?to=https%3A%2F%2Fmaker.example.org%2Fmodels%2F7', 'https://maker.example.org/models/7']);
  const naming = promotable({ reproUrl: SIGN_IN, proposal: proposal({ title: 'The cookie banner on the example.com sign-in for maker.example.org stays open' }) });
  for (const [registered, outcome] of [[Date.now() - 365 * DAY, 'promoted'], [Date.now() - 30 * DAY, 'needs-owner']] as const) {
    const f = fixture(t), c = reproConfig(f, { enabled: true }), stubs = lookups({}, { 'example.org': registered });
    f.mode({ stdout: reply(naming), review: safe, urlReview: reply({ verdict: 'clear', reason: null }) });
    await pass(f, {}, c);
    const [result] = await pass(f, { reproLookups: stubs }, c);
    assert.deepEqual([result.outcome, result.reason], [outcome, outcome === 'promoted' ? undefined : 'linked reproUrl: maker.example.org domain-too-new']);
    assert.ok(stubs.calls.includes('rdap example.org'), 'the linked site gets the page\'s checks');
  }
});

for (const reason of ['user-content', 'looks-like-phishing']) {
  test(`a proposal naming a questionable linked site needs the owner for ${reason}`, async t => {
    const f = fixture(t), c = reproConfig(f, { enabled: true });
    const proposalText = proposal({ title: 'The cookie banner for maker.example.org stays open' });
    f.mode({ stdout: reply(promotable({ reproUrl: SIGN_IN, proposal: proposalText })), review: safe, urlReview: reply({ verdict: 'questionable', reason }) });
    await pass(f, {}, c);
    const [result] = await pass(f, { reproLookups: lookups() }, c);
    assert.deepEqual([result.outcome, result.reason], ['needs-owner', `linked reproUrl: maker.example.org ${reason}`]);
  });
}

test('owner approval cannot exempt an invalid reproduction host from proposal lint', async t => {
  const f = fixture(t), c = reproConfig(f, { enabled: true });
  await resolveReport(c, f.store, f.kanvil, current(f, 'TALIN-5').id, 'promote');
  f.mode({ stdout: reply(namingSite({ reproUrl: 'https://shop.example.com:8443/' })), review: safe });
  await pass(f, {}, c);
  const [result] = await pass(f, {}, c);
  assert.equal(result.outcome, 'promotion-blocked');
  assert.match(result.reason!, /^lint: .* in title .*example\.com/);
});

test('the owner\'s approval takes a URL with no lookups and no review, but not past the credential check', async t => {
  for (const [url, rendered] of [[SHOP, true], ['https://user:pw@shop.example.com/', false]] as const) {
    const f = fixture(t), c = reproConfig(f, { enabled: true }), stubs = lookups();
    await resolveReport(c, f.store, f.kanvil, current(f, 'TALIN-5').id, 'promote');
    f.mode({ stdout: reply(promotable({ reproUrl: url })), review: safe });
    await pass(f, {}, c);
    assert.equal((await pass(f, { reproLookups: stubs }, c))[0].outcome, 'promoted');
    assert.equal(current(f, 'TAL-100').description!.includes('<https://shop.example.com/products/42>'), rendered, url);
    const safety = f.calls().find(call => call.stdin.startsWith('You review a ticket'))!;
    assert.equal(safety.stdin.includes('reproducing or checking the behaviour there is normal work'), rendered, url);
    assert.deepEqual([stubs.calls, urlCalls(f).length], [[], 0]);
  }
});

test('an inbox without reproUrls enabled ignores the reproduction URL', async t => {
  const f = fixture(t), c = reproConfig(f, { enabled: false }), stubs = lookups();
  f.mode({ stdout: reply(promotable({ reproUrl: SHOP })), review: safe, urlReview: reply({ verdict: 'clear', reason: null }) });
  await pass(f, {}, c);
  assert.equal((await pass(f, { reproLookups: stubs }, c))[0].outcome, 'promoted');
  assert.ok(!current(f, 'TAL-100').description!.includes('Reproduce at'));
  assert.deepEqual([stubs.calls, urlCalls(f).length], [[], 0]);
  assert.ok(!f.calls().find(call => call.stdin.startsWith('You review a ticket'))!.stdin.includes('reproducing or checking the behaviour there is normal work'), 'with no checked site the review keeps its rule against fetching');
});
