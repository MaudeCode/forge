import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dns, machine, newFolders, oldFolders, settings, type Machine } from './install-fixture.ts';

// What each installed service was given: its program, its logs and the settings in its definition.
function installAll(m: Machine, label: string, env: Record<string, string>) {
  for (const name of ['install.ts', 'install-web.ts', 'install-dns.ts', 'install-deploy.ts']) m.script(name, env);
  return ['', '.web', '.dns', '.deploy'].map(suffix => {
    const path = join(m.home, 'Library/LaunchAgents', `${label}${suffix}.plist`);
    assert.ok(existsSync(path), `no service ${label}${suffix}`);
    return readFileSync(path, 'utf8').replaceAll(m.home, '~');
  });
}

for (const [name, folders, env, expected] of [
  ['a first install uses the Forge names', [], m => settings({ config: join(m.home, 'own.jsonc') }), { config: '~/own.jsonc' }],
  ['old folders and old settings beside the Forge ones are ignored', [...oldFolders, ...newFolders],
    () => `T3_FACTORY_CONFIG=/unused/old.jsonc\nT3_FACTORY_SERVICE_LABEL=local.unused\n${settings({})}`, {}],
  ['an explicit label and configuration path are used as given', newFolders, m => settings({ config: join(m.home, 'own.jsonc'), label: 'com.example.forge' }),
    { config: '~/own.jsonc', label: 'com.example.forge' }],
] as [string, string[], (m: Machine) => string, { config?: string; label?: string }][]) {
  test(`services: ${name}`, t => {
    const m = machine(t), data = '~/.local/share/forge', logs = '~/Library/Logs/forge';
    for (const folder of folders) mkdirSync(join(m.home, folder), { recursive: true });
    for (const folder of folders.filter(folder => folder.startsWith('.config'))) { m.file(join(m.home, folder, 'config.jsonc'), '{}'); dns(m, folder); }
    if (!folders.length) dns(m, '.config/forge');
    m.file(join(m.home, 'own.jsonc'), '{}');
    const [scheduler, web, updater, deployer] = installAll(m, expected.label ?? 'local.forge', { FORGE_ENV: m.file(join(m.home, 'forge.env'), env(m)) });
    const has = (plist: string, ...values: string[]) => { for (const value of values) assert.ok(plist.includes(`<string>${value}</string>`), `${value} is not in ${plist}`); };
    has(scheduler, `${data}/app/src/main.ts`, expected.config ?? '~/.config/forge/config.jsonc', `${logs}.log`, `${logs}-error.log`);
    has(web, `${data}/app/src/main.ts`, `${logs}-web.log`, `${logs}-web-error.log`);
    has(updater, `${data}/app/scripts/update-dns.ts`, '~/.config/forge/dns.json', `${logs}-dns.log`, `${logs}-dns-error.log`);
    has(deployer, `${data}/app/scripts/deploy.ts`, `${data}/deploy/source`, `${data}/deploy/tag`, `${logs}-deploy.log`, `${logs}-deploy-error.log`);
  });
}

for (const [name, command, args] of [
  ['forge status', process.execPath, ['src/main.ts', 'status']],
  ['install-release', './install-release', []],
] as [string, string, string[]][]) {
  test(`${name} stops before changing anything when only an old installation is present`, t => {
    const m = machine(t);
    for (const folder of oldFolders) mkdirSync(join(m.home, folder), { recursive: true });
    cpSync(join(import.meta.dirname, '../install-release'), join(m.root, 'install-release'));
    m.stub('node', `exec ${process.execPath} "$@"`);
    m.stub('npm', `touch ${m.root}/npm-ran`);
    // Everything either command needs to go ahead, so only the old installation can stop it.
    const config = m.file(join(m.home, 'own.jsonc'), readFileSync(join(m.root, 'config.example.jsonc'), 'utf8').replace('/absolute/path/to/forge-state', join(m.home, 'state')));
    const env = m.file(join(m.home, 'forge.env'), settings({ config }));
    const before = readdirSync(m.dir, { recursive: true }).sort();
    const { status, stderr } = m.run(command, args, { FORGE_ENV: env });
    assert.equal(status, 1);
    assert.match(stderr, /v0\.45\.0.*migrate-to-forge\.ts --apply/);
    assert.deepEqual(readdirSync(m.dir, { recursive: true }).sort(), before);
  });
}

for (const [name, prepare, kept] of [
  ['removes the old command that v0.45.0 linked to it', (path: string) => symlinkSync('forge', path), false],
  ['keeps an unrelated file under the old command name', (path: string) => writeFileSync(path, 'unrelated'), true],
  ['keeps an unrelated link under the old command name', (path: string) => symlinkSync('/usr/bin/true', path), true],
] as [string, (path: string) => void, boolean][]) {
  test(`installing the command ${name}`, t => {
    const m = machine(t), bin = join(m.home, '.local/bin'), old = join(bin, 't3-factory');
    m.file(join(m.home, '.config/forge/config.jsonc'), '{}');
    mkdirSync(bin, { recursive: true });
    prepare(old);
    const held = () => { const stat = lstatSync(old, { throwIfNoEntry: false }); return stat && (stat.isSymbolicLink() ? readlinkSync(old) : readFileSync(old, 'utf8')); };
    const before = held();
    m.script('install.ts');
    assert.match(m.run(join(bin, 'forge'), ['unknown-command']).stderr, /^Usage: forge /);
    assert.equal(held(), kept ? before : undefined);
  });
}

// A machine whose four services run from an installed runtime marked "old". `events` lists what launchctl was asked to
// change, each with the runtime installed at that moment. `deployer` is the deploy service's
// process, and `onUnload` a shell command to run as each service is unloaded.
function installed(t: TestContext, { deployer = 1, onUnload = ':' } = {}) {
  const m = machine(t), data = join(m.home, '.local/share/forge'), app = join(data, 'app'), agents = join(m.home, 'Library/LaunchAgents');
  const services = ['local.forge', 'local.forge.web', 'local.forge.dns', 'local.forge.deploy'];
  const state = join(m.dir, 'loaded'), log = join(m.dir, 'events'), plist = (label: string) => join(agents, `${label}.plist`);
  for (const entry of ['LICENSE', '.env', 'src/names.ts', 'scripts/update-dns.ts', 'scripts/deploy.ts', 'node_modules/zod/package.json']) m.file(join(app, entry), 'old');
  for (const label of services) { m.file(join(state, label), ''); chmodSync(m.file(plist(label), 'old'), 0o644); }
  m.file(join(m.home, '.local/bin/forge'), 'old');
  m.file(join(m.home, '.config/forge/config.jsonc'), '{}');
  m.file(join(m.root, 'LICENSE'), 'new');
  dns(m, '.config/forge');
  cpSync(join(import.meta.dirname, '../install-release'), join(m.root, 'install-release'));
  m.stub('node', `exec ${process.execPath} "$@"`);
  m.stub('npm', 'exit 0');
  m.stub('launchctl', `case $1 in
print) [ "\${2##*/}" != local.forge.deploy ] || echo "	pid = ${deployer}"; [ -e "${state}/\${2##*/}" ]; exit;;
bootout) label=\${2##*/}; rm "${state}/$label" || exit 3; ${onUnload};;
bootstrap) label=$(basename "$3" .plist); touch "${state}/$label";;
esac
echo "$1 $label $(cat "${app}/LICENSE")" >> "${log}"`);
  const events = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  const install = (command: string, env: Record<string, string> = {}) => command.endsWith('.ts')
    ? m.run(process.execPath, [join('scripts', command)], env) : m.run(command, [], env);
  return { ...m, data, app, plist, services, events, install, env: m.file(join(m.home, 'forge.env'), settings({})) };
}

for (const [command, written] of [['./install-release', ['local.forge', 'local.forge.web']], ['install.ts', ['local.forge']], ['install-web.ts', ['local.forge.web']]] as const) {
  test(`${command} replaces the runtime once, while no service runs from it`, t => {
    const m = installed(t), { status, stderr } = m.install(command, { FORGE_ENV: m.env });
    assert.equal(status, 0, stderr);
    assert.deepEqual(m.events(), [...m.services.map(label => `bootout ${label} old`), ...m.services.map(label => `bootstrap ${label} new`)]);
    for (const label of m.services) {
      const wrote = (written as readonly string[]).includes(label);
      assert.equal(readFileSync(m.plist(label), 'utf8') !== 'old', wrote, label);
      if (wrote) assert.equal(statSync(m.plist(label)).mode & 0o777, 0o600, `${label} kept its looser mode`);
    }
    if (command !== 'install-web.ts') assert.equal(statSync(join(m.home, '.local/bin/forge')).mode & 0o777, 0o755);
    assert.deepEqual(readdirSync(m.data), ['app'], 'staged or previous runtimes were left behind');
  });
}

test('a release installed by the deploy service does not unload that service, which would end the install', t => {
  // This process stands in for the deploy service's: install-release and its installer descend from it.
  const m = installed(t, { deployer: process.pid }), { status, stderr } = m.install('./install-release', { FORGE_ENV: m.env });
  assert.equal(status, 0, stderr);
  const others = m.services.filter(label => label !== 'local.forge.deploy');
  assert.deepEqual(m.events(), [...others.map(label => `bootout ${label} old`), ...others.map(label => `bootstrap ${label} new`)]);
});

test('an install that fails after unloading the services starts them again on the previous runtime', t => {
  const m = installed(t, { onUnload: 'rm -rf "$HOME"/.local/share/forge/app.staging-*' }), { status, stderr } = m.install('./install-release', { FORGE_ENV: m.env });
  assert.equal(status, 1);
  assert.match(stderr, /ENOENT.*app\.staging-/);
  assert.deepEqual(m.events(), [...m.services.map(label => `bootout ${label} old`), ...m.services.map(label => `bootstrap ${label} old`)]);
  for (const label of m.services) assert.equal(readFileSync(m.plist(label), 'utf8'), 'old', label);
});

for (const command of ['./install-release', 'install-dns.ts', 'install-deploy.ts']) {
  test(`${command} changes nothing when a service definition is invalid`, t => {
    const m = installed(t);
    m.stub('plutil', 'exit 1');
    assert.notEqual(m.install(command, { FORGE_ENV: m.env }).status, 0);
    assert.deepEqual(m.events(), []);
    for (const label of m.services) assert.equal(readFileSync(m.plist(label), 'utf8'), 'old', label);
    assert.deepEqual(readdirSync(dirname(m.plist(''))).sort(), m.services.map(label => `${label}.plist`).sort());
    for (const path of [join(m.app, 'LICENSE'), join(m.app, 'scripts/update-dns.ts'), join(m.app, 'scripts/deploy.ts'), join(m.home, '.local/bin/forge')]) assert.equal(readFileSync(path, 'utf8'), 'old', path);
  });
}

test('install-web.ts without an .env keeps the installed one and puts its Node on the service PATH', t => {
  const m = installed(t), { status, stderr } = m.install('install-web.ts', { FORGE_AUTH_MODE: 'pairing', FORGE_WEB_SESSION_SECRET: 's'.repeat(32) });
  assert.equal(status, 0, stderr);
  assert.equal(readFileSync(join(m.app, '.env'), 'utf8'), 'old');
  const path = /<key>PATH<\/key><string>([^<]*)/.exec(readFileSync(m.plist('local.forge.web'), 'utf8'))?.[1];
  assert.ok(path?.split(':').includes(dirname(process.execPath)), path);
});

test('install-web.ts without a configuration changes nothing', t => {
  const m = installed(t), { status, stderr } = m.install('install-web.ts', { FORGE_ENV: m.env, FORGE_CONFIG: join(m.home, 'missing.jsonc') });
  assert.equal(status, 1);
  assert.match(stderr, /Create the configuration/);
  assert.deepEqual(m.events(), []);
  assert.equal(readFileSync(join(m.app, 'LICENSE'), 'utf8'), 'old');
});

test('install-dns.ts replaces only its own script in the runtime other services run from', t => {
  const m = installed(t), { status, stderr } = m.install('install-dns.ts', { FORGE_ENV: m.env });
  assert.equal(status, 0, stderr);
  assert.equal(readFileSync(join(m.app, 'src/names.ts'), 'utf8'), 'old');
  assert.equal(readFileSync(join(m.app, 'scripts/update-dns.ts'), 'utf8'), readFileSync(join(m.root, 'scripts/update-dns.ts'), 'utf8'));
  assert.deepEqual(m.events(), ['bootout local.forge.dns old', 'bootstrap local.forge.dns old']);
});
