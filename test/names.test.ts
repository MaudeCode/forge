import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
