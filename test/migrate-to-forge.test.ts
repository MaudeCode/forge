import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual, parseEnv } from 'node:util';
import { loadConfig } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { dns, machine, oldFolders, oldKeys, settings } from './install-fixture.ts';

const services = ['', '.web', '.dns', '.deploy'], oldLabel = 'com.example.scheduler', newLabel = 'com.example.forge';

// launchd: which services are loaded, with the definition each was started from, and a journal of every change.
// A scheduler answers on the control socket of the stateDir its definition leads to, as the real one does.
const launchctl = (dir: string) => `cd ${dir}/launchd
case "$1" in
print) [ -e "loaded/\${2##*/}" ] ;;
bootout) label="\${2##*/}"; [ -e "loaded/$label" ] || exit 3; [ -e "stuck/$label" ] && exit 0
  if [ -e "pid/$label" ]; then pid=$(cat "pid/$label"); kill "$pid"; while kill -0 "$pid" 2>/dev/null; do sleep 0.02; done; rm "pid/$label"; fi
  rm "loaded/$label"; echo "stop $label" >> journal ;;
bootstrap) label="$(basename "$3" .plist)"; if [ -e "loaded/$label" ]; then echo 'Input/output error' >&2; exit 5; fi
  echo "start $label beside $(ls loaded | tr '\\n' ' ')" >> journal; cp "$3" "loaded/$label"
  if grep -q '<string>run</string>' "$3" && [ ! -e "silent/$label" ]; then ${process.execPath} ${dir}/scheduler.mjs "$3" >/dev/null 2>&1 & echo $! > "pid/$label"; fi ;;
esac`;
const scheduler = `import { createServer } from 'node:http'; import { readFileSync, rmSync } from 'node:fs';
const config = readFileSync(process.argv[2], 'utf8').match(/<key>FORGE_CONFIG<\\/key><string>([^<]*)/)[1];
const socket = readFileSync(config, 'utf8').match(/"stateDir": "([^"]*)/)[1] + '/control.sock';
rmSync(socket, { force: true });
createServer((request, response) => response.end('{"code":0,"data":{}}')).listen(socket);`;

// A T3 Factory installation with all four services running, made by the real installers under the old names.
function installation(t: TestContext) {
  // Registered before the folder's own cleanup, which removes the process IDs.
  let pids = '';
  t.after(() => { for (const label of pids ? readdirSync(pids) : []) try { process.kill(Number(readFileSync(join(pids, label), 'utf8'))); } catch { /* Already gone. */ } });
  const m = machine(t), at = (path: string) => join(m.home, path), [config, data] = oldFolders.map(at), stateDir = join(data, 'state');
  for (const folder of ['loaded', 'stuck', 'silent', 'invalid', 'pid']) mkdirSync(join(m.dir, 'launchd', folder), { recursive: true });
  pids = join(m.dir, 'launchd/pid');
  m.file(join(m.dir, 'scheduler.mjs'), scheduler);
  m.stub('launchctl', launchctl(m.dir));
  m.stub('plutil', `[ ! -e "${m.dir}/launchd/invalid/$(basename "$2" .plist)" ]`);
  const configFile = m.file(join(config, 'config.jsonc'), `// Prompts live in ${config}.\n${readFileSync(join(m.root, 'config.example.jsonc'), 'utf8')
    .replace('/absolute/path/to/factory-state', stateDir).replaceAll('/absolute/path/to/repository', at('.config/t3-factory-repository')).replaceAll('/absolute/path/to', config)}`);
  dns(m, oldFolders[0]);
  writeFileSync(join(config, 'dns.json'), readFileSync(join(config, 'dns.json'), 'utf8').replace(at('dns-key'), m.file(join(config, 'dns-key'), 'key')));
  const env = m.file(at('factory.env'), `# Deployment\n${settings(oldKeys, { config: configFile, label: oldLabel })}KANVIL_API_KEY="kanvil secret=value"\n`);
  const store = new Store(stateDir);
  const run = (table: string, id: string, reportPath: string, state = 'complete') => store.db.prepare(`INSERT INTO ${table}(id, data) VALUES(?, ?)`).run(id, JSON.stringify({ id, state, reportPath, reason: `kept ${data}/state` }));
  run('jobs', 'recent', m.file(join(stateDir, 'reports/recent.json'), 'recent'));
  run('jobs', 'no-report', join(stateDir, 'reports/no-report.json'), 'dismissed');
  run('job_history', 'archived', m.file(join(data, 'reports/archived.json'), 'archived'));
  store.db.prepare('INSERT INTO job_commands VALUES(?, ?)').run('recent', JSON.stringify(`Write ${stateDir}/reports/recent.json`));
  store.close();
  for (const name of ['install.ts', 'install-web.ts', 'install-dns.ts', 'install-deploy.ts']) m.script(name, { FORGE_ENV: env });
  rmSync(join(m.dir, 'launchd/journal'));

  const values = Object.values(parseEnv(readFileSync(env, 'utf8'))) as string[];
  // Runs the command. `preload` is code its process alone runs first. No run may print a value from .env.
  const migrate = (args: string[], { preload = '', selected = env } = {}) => {
    const result = m.run(process.execPath, [...preload ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`] : [], join(m.root, 'scripts/migrate-to-forge.ts'), ...args], { FORGE_ENV: selected });
    const output = result.stdout + result.stderr;
    for (const value of values) assert.ok(!output.includes(value), `a value from .env is in the output: ${output}`);
    return { status: result.status, output, backup: output.match(/^Backup: (.*)$/m)?.[1] };
  };
  const sql = (folder: string, query: string) => { using db = new DatabaseSync(at(`${folder}/state/state.sqlite`)); return db.prepare(query).all().map(row => ({ ...row })); };
  const runs = (folder: string) => ['jobs', 'job_history', 'job_commands'].flatMap(table => sql(folder, `SELECT '${table}' AS source, id, data FROM ${table} ORDER BY id`));
  const journal = () => existsSync(join(m.dir, 'launchd/journal')) ? readFileSync(join(m.dir, 'launchd/journal'), 'utf8').trim().split('\n') : [];
  // Every folder, file and link with its mode and content, the runs, and the definition each loaded service runs from.
  const snapshot = () => {
    const entries: Record<string, unknown> = { runs: runs(oldFolders[1]) };
    const walk = (dir: string, base: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name), stat = lstatSync(path), key = relative(base, path);
        if (/-migration-|state\.sqlite|control\.sock|^Library\/Logs/.test(key)) continue;
        entries[key] = [stat.mode, stat.isSymbolicLink() ? readlinkSync(path) : stat.isDirectory() ? 'folder' : readFileSync(path, 'utf8')];
        if (stat.isDirectory()) walk(path, base);
      }
    };
    walk(m.home, m.home); walk(join(m.dir, 'launchd/loaded'), m.dir);
    return entries;
  };
  // The entries that differ from an earlier snapshot, each with its value then and now.
  const changes = (before: Record<string, unknown>) => {
    const after = snapshot();
    return Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => !isDeepStrictEqual(before[key], after[key])).map(key => [key, [before[key], after[key]]]));
  };
  return { ...m, at, changes, config, data, stateDir, env, migrate, sql, runs, journal, snapshot, mark: (kind: string, label: string) => writeFileSync(join(m.dir, 'launchd', kind, label), '') };
}
type Installation = ReturnType<typeof installation>;

const apply = ['--apply', '--label', newLabel];
// Time in the command's own process passes 30 times as fast, so its waits for launchd and the scheduler end soon.
const fastClock = 'const real = Date.now, start = real(); Date.now = () => start + (real() - start) * 30;';
// The first call of a file system function that names `text` fails.
const failOnce = (name: string, text: string) => `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const real = fs.${name}; fs.${name} = (...args) => { if (!args.slice(0, 2).join(' ').includes('${text}')) return real(...args);
  fs.${name} = real; syncBuiltinESMExports(); throw new Error('injected'); }; syncBuiltinESMExports();`;

test('a dry run lists every step and changes nothing', t => {
  const i = installation(t), state = readdirSync(i.stateDir), before = i.snapshot();
  const { status, output } = i.migrate([]);
  assert.equal(status, 0, output);
  assert.deepEqual([...output.matchAll(/^\d\. (\w+)/gm)].map(match => match[1]), ['Unload', 'Save', 'Rename', 'Leave', 'Rename', 'Install']);
  assert.deepEqual(readdirSync(i.stateDir), state);
  assert.deepEqual(i.changes(before), {});
  assert.deepEqual(i.journal(), []);
});

for (const [name, prepare, reason] of [
  ...['dispatching', 'running', 'waiting'].map(state => [`a job is ${state}`, (i: Installation) => i.sql(oldFolders[1], `UPDATE jobs SET data = json_set(data, '$.state', '${state}') WHERE id = 'recent'`), /1 run still active/]),
  ['a Forge folder has content', (i: Installation) => i.file(i.at('.config/forge/config.jsonc'), '{}'), /\.config\/forge already exists with content/],
  ['a folder is on another volume', (i: Installation) => { renameSync(i.config, i.at('elsewhere')); symlinkSync('/dev', i.config); }, /is on another volume/],
  ['.env names no installed scheduler', (i: Installation) => writeFileSync(i.env, readFileSync(i.env, 'utf8').replace(oldLabel, 'com.example.other')), /no installed scheduler service/],
  ['a service already has the new label', (i: Installation) => i.file(i.at(`Library/LaunchAgents/${newLabel}.plist`), ''), /already installed as com\.example\.forge/],
] as [string, (i: Installation) => void, RegExp][]) {
  test(`--apply refuses when ${name}`, t => {
    const i = installation(t);
    prepare(i);
    const before = i.snapshot(), { status, output } = i.migrate(apply);
    assert.equal(status, 1);
    assert.match(output, reason);
    assert.deepEqual(i.changes(before), {});
    assert.deepEqual(i.journal(), []);
    assert.deepEqual(readdirSync(i.at('.local/share')).filter(entry => entry.includes('migration')), []);
  });
}

test('--apply moves the folders, runs, settings and services to the Forge names', t => {
  const i = installation(t), values = parseEnv(readFileSync(i.env, 'utf8')), text = readFileSync(join(i.config, 'config.jsonc'), 'utf8');
  const old = i.runs(oldFolders[1]) as { id: string; source: string; data: string }[];
  const { status, output, backup } = i.migrate(apply);
  assert.equal(status, 0, output);

  const [config, data] = [i.at('.config/forge'), i.at('.local/share/forge')];
  const stored = i.runs('.local/share/forge') as typeof old;
  assert.deepEqual(stored, old.map(row => row.source === 'job_commands' ? row : { ...row, data: JSON.stringify({ ...JSON.parse(row.data), reportPath: JSON.parse(row.data).reportPath.replace(i.data, data) }) }));
  assert.deepEqual(['recent', 'archived'].map(id => readFileSync(JSON.parse(stored.find(row => row.id === id)!.data).reportPath, 'utf8')), ['recent', 'archived']);
  writeFileSync(join(i.stateDir, 'reports/late.json'), 'late');
  assert.equal(readFileSync(join(data, 'state/reports/late.json'), 'utf8'), 'late');

  // A folder beside the old one whose name only starts the same is not part of the installation.
  assert.equal(readFileSync(join(config, 'config.jsonc'), 'utf8'), text.replaceAll(/\.config\/t3-factory(?!-repository)/g, '.config/forge').replaceAll(i.data, data));
  assert.equal(loadConfig(join(config, 'config.jsonc')).stateDir, join(data, 'state'));
  assert.equal(JSON.parse(readFileSync(join(config, 'dns.json'), 'utf8')).apiKeyFile, join(config, 'dns-key'));

  const renamed = Object.fromEntries(Object.entries(values).map(([key, value]) => [key.replace(/^(T3_)?FACTORY_/, 'FORGE_'), value]));
  for (const path of [i.env, join(data, 'app/.env')]) assert.deepEqual({ ...parseEnv(readFileSync(path, 'utf8')) }, { ...renamed, FORGE_SERVICE_LABEL: newLabel });
  assert.match(output, /FORGE_CONFIG in \.env still names an old folder/);

  assert.deepEqual(readdirSync(join(i.dir, 'launchd/loaded')), services.map(suffix => newLabel + suffix).sort());
  assert.deepEqual(readdirSync(i.at('Library/LaunchAgents')), services.map(suffix => `${newLabel}${suffix}.plist`).sort());
  const journal = i.journal(), firstStart = journal.findIndex(line => line.startsWith('start'));
  assert.deepEqual(journal.slice(0, firstStart).sort(), services.map(suffix => `stop ${oldLabel}${suffix}`).sort());
  assert.ok(!journal.slice(firstStart).join().includes(oldLabel), 'an old service was loaded beside a new one');

  assert.equal(statSync(backup!).mode & 0o777, 0o700);
  const saved = readdirSync(backup!).filter(name => name !== 'app');
  for (const name of ['state.sqlite', 'factory.env', '.env', 'config.jsonc', 'dns.json', ...services.map(suffix => `${oldLabel}${suffix}.plist`)]) assert.ok(saved.some(file => file.replace(/^\d+-/, '') === name), `${name} is not in the backup`);
  for (const name of saved) assert.equal(statSync(join(backup!, name)).mode & 0o777, 0o600, name);
});

test('nothing moves while launchd still has an old service loaded', t => {
  const i = installation(t), before = i.snapshot();
  i.mark('stuck', `${oldLabel}.web`);
  const { status, output } = i.migrate(apply, { preload: fastClock });
  assert.equal(status, 1);
  assert.match(output, /launchd still has the web service loaded/);
  assert.deepEqual(i.changes(before), {});
  assert.ok(!i.journal().join().includes(newLabel));
});

for (const [name, step, reason, failure] of [
  ['saving the backup', 2, /injected/, () => ({ preload: failOnce('writeFileSync', '-dns.json') })],
  ['renaming the second folder', 3, /injected/, () => ({ preload: failOnce('renameSync', '.config/forge') })],
  ['changing the second table', 3, /injected/, i => { i.sql(oldFolders[1], "CREATE TRIGGER fault BEFORE UPDATE ON job_history BEGIN SELECT RAISE(ABORT, 'injected'); END"); return {}; }],
  ['changing dns.json', 3, /injected/, () => ({ preload: failOnce('writeFileSync', '.config/forge/dns.json') })],
  ['leaving the second link', 4, /injected/, () => ({ preload: failOnce('symlinkSync', '.config/forge') })],
  ['renaming the settings in the second .env', 5, /injected/, () => ({ preload: failOnce('writeFileSync', 'forge/app/.env') })],
  ['installing the web service', 6, /The web installer failed/, i => { i.mark('invalid', `${newLabel}.web`); return {}; }],
  ['starting a scheduler that never answers', 6, /The new scheduler does not answer/, i => { i.mark('silent', newLabel); return { preload: fastClock }; }],
  ['installing the last service', 6, /The deploy installer failed/, i => { i.mark('invalid', `${newLabel}.deploy`); return {}; }],
] as [string, number, RegExp, (i: Installation) => { preload?: string }][]) {
  test(`a failure while ${name} puts everything back`, t => {
    const i = installation(t), options = failure(i), before = i.snapshot();
    const { status, output, backup } = i.migrate(apply, options);
    assert.equal(status, 1);
    assert.equal(Number(output.match(/^\d(?=\. )/gm)!.at(-1)), step);
    assert.match(readFileSync(join(backup!, 'migration.log'), 'utf8'), reason);
    assert.match(output, /^Failed: [^]*old folders, settings and services are back$/m);
    assert.deepEqual(i.changes(before), {});
  });
}

test('--rollback undoes a finished move and keeps what changed since', t => {
  // This installation's only .env is the one inside the runtime that the move replaces.
  const i = installation(t), before = i.snapshot(), selected = join(i.data, 'app/.env');
  const { backup } = i.migrate(apply, { selected });
  const config = i.at('.config/forge/config.jsonc'), reportPath = i.file(i.at('.local/share/forge/state/reports/later.json'), 'later');
  appendFileSync(config, `// Changed after the move to ${i.at('.config/forge')}\n`);
  i.sql('.local/share/forge', `INSERT INTO jobs(id, data) VALUES('later', '${JSON.stringify({ id: 'later', state: 'running', reportPath })}')`);

  const refused = i.migrate(['--rollback', backup!], { selected });
  assert.equal(refused.status, 1);
  assert.match(refused.output, /1 run still active/);
  i.sql('.local/share/forge', "UPDATE jobs SET data = json_set(data, '$.state', 'complete') WHERE id = 'later'");

  const { status, output } = i.migrate(['--rollback', backup!], { selected });
  assert.equal(status, 0, output);
  const [mode, text] = before['.config/t3-factory/config.jsonc'] as [number, string], runs = before.runs as unknown[];
  const later = { source: 'jobs', id: 'later', data: JSON.stringify({ id: 'later', state: 'complete', reportPath: join(i.stateDir, 'reports/later.json') }) };
  assert.deepEqual(i.changes(before), {
    runs: [runs, [later, ...runs]],
    '.config/t3-factory/config.jsonc': [[mode, text], [mode, `${text}// Changed after the move to ${i.config}\n`]],
    '.local/share/t3-factory/state/reports/later.json': [undefined, [0o100600, 'later']],
  });
});
