import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeEntries } from '../scripts/launchd.ts';

const checkout = join(import.meta.dirname, '..');

// A home folder and a checkout of this source. launchctl, plutil and gh are stand-ins, so no real service is touched.
function machine(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'names-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home'), root = join(dir, 'checkout'), bin = join(dir, 'bin');
  for (const path of [home, root, bin]) mkdirSync(path);
  for (const entry of runtimeEntries) {
    if (entry === 'node_modules') symlinkSync(join(checkout, entry), join(root, entry));
    else cpSync(join(checkout, entry), join(root, entry), { recursive: true });
  }
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('launchctl', '[ "$1" != print ]');
  stub('plutil', 'exit 0');
  stub('gh', 'echo https://github.com/example/repository');
  stub('caddy', 'env');
  const file = (path: string, text: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text, { mode: 0o600 }); return path; };
  const run = (command: string, args: string[], env: Record<string, string> = {}) =>
    spawnSync(command, args, { cwd: root, encoding: 'utf8', env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, NODE_NO_WARNINGS: '1', ...env } });
  const script = (name: string, env?: Record<string, string>) => {
    const result = run(process.execPath, [join(root, 'scripts', name)], env);
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    return result.stdout;
  };
  return { home, root, file, run, script };
}
type Machine = ReturnType<typeof machine>;

const dns = (m: Machine, folder: string) => m.file(join(m.home, folder, 'dns.json'), JSON.stringify({
  recordUrl: 'https://gateway.example.com/proxy/network/integration/v1/sites/11111111-1111-4111-8111-111111111111/dns/policies/22222222-2222-4222-8222-222222222222',
  hostname: 'factory.example.com', apiKeyFile: m.file(join(m.home, 'dns-key'), 'key'),
}));

// What each installed service was given: its program, its logs and the settings in its definition.
function installAll(m: Machine, label: string, env: Record<string, string>) {
  for (const name of ['install.ts', 'install-web.ts', 'install-dns.ts', 'install-deploy.ts']) m.script(name, env);
  return ['', '.web', '.dns', '.deploy'].map(suffix => {
    const path = join(m.home, 'Library/LaunchAgents', `${label}${suffix}.plist`);
    assert.ok(existsSync(path), `no service ${label}${suffix}`);
    return readFileSync(path, 'utf8').replaceAll(m.home, '~');
  });
}

const settings = (prefix: { app: string; web: string }, values: { config?: string; label?: string }) => [
  ...values.config ? [`${prefix.app}CONFIG=${values.config}`] : [], ...values.label ? [`${prefix.app}SERVICE_LABEL=${values.label}`] : [],
  `${prefix.web}AUTH_MODE=pairing`, `${prefix.web}WEB_SESSION_SECRET=${'s'.repeat(32)}`,
].join('\n') + '\n';
const oldKeys = { app: 'T3_FACTORY_', web: 'FACTORY_' }, newKeys = { app: 'FORGE_', web: 'FORGE_' };
const oldFolders = ['.config/t3-factory', '.local/share/t3-factory'], newFolders = ['.config/forge', '.local/share/forge'];

for (const [name, folders, env, expected] of [
  ['old folders and old settings keep the old names', oldFolders, () => ({ T3_FACTORY_ENV: settings(oldKeys, {}) }), { name: 't3-factory' }],
  ['old folders and Forge settings keep the old folders', oldFolders, () => ({ FORGE_ENV: settings(newKeys, {}) }), { name: 't3-factory' }],
  ['Forge folders use the Forge names', newFolders, () => ({ FORGE_ENV: settings(newKeys, {}) }), { name: 'forge' }],
  ['Forge folders win over old ones', [...oldFolders, ...newFolders], () => ({ T3_FACTORY_ENV: settings(oldKeys, {}) }), { name: 'forge' }],
  ['a first install uses the Forge names', [], (m: Machine) => ({ FORGE_ENV: settings(newKeys, { config: join(m.home, 'own.jsonc') }) }), { name: 'forge', config: '~/own.jsonc' }],
  ['an old explicit label and configuration path are used as given', oldFolders, (m: Machine) => ({ T3_FACTORY_ENV: settings(oldKeys, { config: join(m.home, 'own.jsonc'), label: 'com.example.scheduler' }) }),
    { name: 't3-factory', config: '~/own.jsonc', label: 'com.example.scheduler' }],
  ['Forge settings win over old ones', newFolders, (m: Machine) => ({
    FORGE_ENV: settings(oldKeys, { config: '/unused/old.jsonc', label: 'local.unused' }) + settings(newKeys, { config: join(m.home, 'own.jsonc'), label: 'com.example.forge' }),
    T3_FACTORY_ENV: 'T3_FACTORY_SERVICE_LABEL=local.unused\n' }), { name: 'forge', config: '~/own.jsonc', label: 'com.example.forge' }],
] as [string, string[], (m: Machine) => Record<string, string>, { name: string; config?: string; label?: string }][]) {
  test(`services: ${name}`, t => {
    const m = machine(t), data = `~/.local/share/${expected.name}`, logs = `~/Library/Logs/${expected.name}`;
    for (const folder of folders) mkdirSync(join(m.home, folder), { recursive: true });
    for (const folder of folders.filter(folder => folder.startsWith('.config'))) { m.file(join(m.home, folder, 'config.jsonc'), '{}'); dns(m, folder); }
    if (!folders.length) dns(m, '.config/forge');
    m.file(join(m.home, 'own.jsonc'), '{}');
    const files = Object.fromEntries(Object.entries(env(m)).map(([key, text]) => [key, m.file(join(m.home, `${key}.env`), text)]));
    const [scheduler, web, updater, deployer] = installAll(m, expected.label ?? `local.${expected.name}`, files);
    const has = (plist: string, ...values: string[]) => { for (const value of values) assert.ok(plist.includes(`<string>${value}</string>`), `${value} is not in ${plist}`); };
    has(scheduler, `${data}/app/src/main.ts`, expected.config ?? `~/.config/${expected.name}/config.jsonc`, `${logs}.log`, `${logs}-error.log`);
    has(web, `${data}/app/src/main.ts`, `${logs}-web.log`, `${logs}-web-error.log`);
    has(updater, `${data}/app/scripts/update-dns.ts`, `~/.config/${expected.name}/dns.json`, `${logs}-dns.log`, `${logs}-dns-error.log`);
    has(deployer, `${data}/app/scripts/deploy.ts`, `${data}/deploy/source`, `${data}/deploy/tag`, `${logs}-deploy.log`, `${logs}-deploy-error.log`);
  });
}

test('forge and t3-factory run the same installed program, replacing an earlier launcher', t => {
  const m = machine(t), command = (name: string) => join(m.home, '.local/bin', name);
  m.file(join(m.home, '.config/t3-factory/config.jsonc'), '{}');
  m.file(command('t3-factory'), '#!/bin/sh\nexit 9\n');
  m.script('install.ts');
  const [forge, old] = ['forge', 't3-factory'].map(name => m.run(command(name), ['unknown-command']));
  assert.match(forge.stderr, /^Usage: forge /);
  assert.deepEqual([old.status, old.stderr], [forge.status, forge.stderr]);
});

test('every old setting reaches its reader under the Forge name, and a Forge value wins', t => {
  const m = machine(t);
  const old = { T3_FACTORY_CONFIG: 'config', T3_FACTORY_SERVICE_LABEL: 'label', T3_FACTORY_LOG_VERBOSE: '1', FACTORY_WEB_HOST: 'host', FACTORY_WEB_PORT: 'port', FACTORY_PUBLIC_ORIGIN: 'origin',
    FACTORY_AUTH_MODE: 'mode', FACTORY_WEB_SESSION_SECRET: 'secret', FACTORY_HOSTNAME: 'hostname', FACTORY_WEB_UPSTREAM: 'old-upstream' };
  const env = m.file(join(m.home, 'settings.env'), Object.entries({ ...old, FORGE_WEB_UPSTREAM: 'upstream' }).map(entry => entry.join('=')).join('\n'));
  // The Caddy stand-in prints the environment it was started with, which is what deploy/Caddyfile reads.
  const seen = m.script('run-caddy.ts', { T3_FACTORY_ENV: env, CLOUDFLARE_API_TOKEN: 'token' }).split('\n').filter(line => line.startsWith('FORGE_'));
  assert.deepEqual(seen.filter(line => !line.startsWith('FORGE_ENV=')).sort(), ['FORGE_AUTH_MODE=mode', 'FORGE_CONFIG=config', 'FORGE_HOSTNAME=hostname', 'FORGE_LOG_VERBOSE=1', 'FORGE_PUBLIC_ORIGIN=origin',
    'FORGE_SERVICE_LABEL=label', 'FORGE_WEB_HOST=host', 'FORGE_WEB_PORT=port', 'FORGE_WEB_SESSION_SECRET=secret', 'FORGE_WEB_UPSTREAM=upstream']);
});
