import test from 'node:test';
import assert from 'node:assert/strict';

// Each `open` is a fresh page load: a new store module over the tab's own sessionStorage, as a browser reload gives.
type Reply = number | object;
let loads = 0;
function tab(t: any) {
  const saved = new Map<string, string>();
  const sessionStorage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, String(value)),
    removeItem: (key: string) => void saved.delete(key),
  };
  const restore: (() => void)[] = [];
  const stub = (key: string, value: unknown) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    restore.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
  };
  t.after(() => restore.reverse().forEach(fn => fn()));
  return async function open(url: string, replies: Record<string, Reply>) {
    const assigned: string[] = [];
    const location = Object.assign(new URL(url), { assign: (to: string) => void assigned.push(to) });
    stub('location', location);
    stub('sessionStorage', sessionStorage);
    stub('history', { replaceState: (_: unknown, __: string, to: string) => { location.href = new URL(to, location.href).href; } });
    stub('fetch', async (path: string) => {
      const reply = replies[path.split('?')[0]];
      return typeof reply === 'number' ? Response.json({ message: 'Sign in' }, { status: reply }) : Response.json(reply);
    });
    const store = await import(new URL(`../web/lib/store.js?page=${++loads}`, import.meta.url).href);
    await store.initialize();
    return { store, assigned, location };
  };
}
const oidc = { mode: 'oidc', loginUrl: 'https://factory.example/auth/login' };
const state = { config: { enabled: false, concurrency: {}, projects: [], models: [] }, status: { jobs: [] } };
const signedOut = { '/api/auth': oidc, '/api/state': 401 };
const signedIn = { '/api/auth': oidc, '/api/state': state, '/api/session': { ok: true } };
const login = (returnTo: string) => `${oidc.loginUrl}?returnTo=${encodeURIComponent(returnTo)}`;

test('a signed-out OIDC deep link starts one sign-in that returns to its path and query', async t => {
  const open = tab(t);
  const page = await open('https://factory.example/start?ticket=APP-123', signedOut);
  assert.deepEqual(page.assigned, [login('/start?ticket=APP-123')]);
  assert.equal(page.store.authenticated.value, false, 'the sign-in screen stays usable if navigation is refused');
  await page.store.initialize();
  assert.deepEqual(page.assigned, [login('/start?ticket=APP-123')], 'a later session check on the same page does not start another');
});

test('returning signed out from a started sign-in waits for the button, and it still signs in', async t => {
  const open = tab(t);
  await open('https://factory.example/runs', signedOut);
  const back = await open('https://factory.example/runs', signedOut);
  assert.deepEqual(back.assigned, [], 'Back from the provider or a reload must not loop to the provider');
  back.store.signIn();
  assert.deepEqual(back.assigned, [login('/runs')]);
});

test('a failed or denied callback keeps a manual sign-in screen across reloads until a sign-in succeeds', async t => {
  const open = tab(t);
  const failed = await open('https://factory.example/?auth_error=denied', signedOut);
  assert.deepEqual(failed.assigned, []);
  assert.match(failed.store.loginError.value, /not completed/);
  assert.equal(failed.location.search, '');
  assert.deepEqual((await open('https://factory.example/', signedOut)).assigned, [], 'refreshing the error screen');
  await open('https://factory.example/', signedIn);
  assert.deepEqual((await open('https://factory.example/', signedOut)).assigned, [login('/')], 'a later visit signs in automatically');
});

test('signing out leaves the sign-in screen in place after a reload', async t => {
  const open = tab(t);
  const page = await open('https://factory.example/', signedIn);
  await page.store.actions.logout();
  assert.equal(page.store.authenticated.value, false);
  assert.deepEqual((await open('https://factory.example/', signedOut)).assigned, []);
});

for (const [name, replies, after] of [
  ['pairing mode', { '/api/auth': { mode: 'pairing', loginUrl: '' }, '/api/state': 401 }, undefined],
  ['an authenticated visit whose session later expires', signedIn, async (store: any) => {
    (globalThis as any).fetch = async () => Response.json({ message: 'Sign in' }, { status: 401 });
    await store.load(false, { quiet: true }).catch(() => {});
  }],
  ['a startup that was unreachable before the server said signed out', { '/api/auth': 503 }, async (store: any) => {
    (globalThis as any).fetch = async (path: string) => path === '/api/auth' ? Response.json(oidc) : Response.json({}, { status: 401 });
    await store.initialize();
  }],
] as const)
  test(`${name} never starts an automatic sign-in`, async t => {
    const page = await tab(t)('https://factory.example/runs', replies);
    await after?.(page.store);
    assert.deepEqual(page.assigned, []);
    if (after) assert.equal(page.store.authenticated.value, false, 'the case reached a signed-out answer');
  });
