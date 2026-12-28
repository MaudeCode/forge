// The disposable environment unit tests run in: temporary directories, Git repositories, configuration, a fake `gh` and provider allowance.
// Each helper undoes itself through `onCleanup`, so a test that fails leaves no directory or environment variable behind.
import type { TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs, { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { configSchema, type Config } from '../src/config.ts';
import { gitTemplate } from './git-template.ts';

const cleanups = new WeakMap<TestContext, (() => unknown)[]>();
/** Runs after the test, newest first, so a store or service closes before its directory goes. `t.after` alone runs oldest first and stops at the first hook that throws; here every step runs. */
export function onCleanup(t: TestContext, undo: () => unknown) {
  const registered = cleanups.get(t);
  if (registered) { registered.push(undo); return; }
  const steps = [undo]; cleanups.set(t, steps);
  t.after(async () => {
    const errors: unknown[] = [];
    while (steps.length) try { await steps.pop()!(); } catch (error) { errors.push(error); }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Several cleanup steps failed');
  });
}

/** Sets an environment variable for one test; `undefined` unsets it. */
export function setEnv(t: TestContext, name: string, value: string | undefined) {
  const set = (value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
  const saved = process.env[name];
  onCleanup(t, () => set(saved));
  set(value);
}

export function createTempDir(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'forge-test-')));
  onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Deliver config edits to the service's real watcher callback, independent of OS event coalescing. */
export function configNotifications(t: TestContext, path: string) {
  const original = fs.watch;
  let notify: ((event: string, file: string) => void) | undefined;
  t.mock.method(fs, 'watch', ((directory: string, ...args: unknown[]) => {
    if (directory !== dirname(path)) return Reflect.apply(original, fs, [directory, ...args]);
    notify = args.at(-1) as typeof notify;
    return Object.assign(new EventEmitter(), { close() { notify = undefined; } });
  }) as typeof fs.watch);
  syncBuiltinESMExports();
  onCleanup(t, () => { fs.watch = original; syncBuiltinESMExports(); });
  return (contents?: string) => {
    if (!notify) throw new Error('The service is not watching its configuration');
    if (contents !== undefined) writeFileSync(path, contents);
    notify('change', basename(path));
  };
}

/** Runs Git in `path` with a fixture identity, whatever `git` a test puts on `PATH`. */
export const git = (path: string, ...args: string[]) =>
  execFileSync('/usr/bin/git', ['-C', path, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { encoding: 'utf8' }).trim();

const template = (commit?: 'local' | 'released') => gitTemplate(repo => {
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'maintenance.auto', 'false');
  if (!commit) return;
  writeFileSync(join(repo, 'file'), 'released\n'); git(repo, 'add', 'file'); git(repo, 'commit', '-qm', 'released');
  if (commit === 'released') git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
}, []);
const templates = { empty: template(), local: template('local'), released: template('released') };

/** A repository on `main` at `repo`, inside a temporary `dir`. `local` commits one `file`; `released` also puts that commit on `origin/main`. */
export function createTempGitRepo(t: TestContext, { commit = 'empty' }: { commit?: keyof typeof templates } = {}) {
  const dir = createTempDir(t), repo = join(dir, 'repo');
  templates[commit](repo);
  return { dir, repo };
}

/** A valid config whose files live in `dir`. An override replaces its whole top-level setting, and `undefined` leaves the default out. Each entry of `projects` is merged over a default project named by its `key`. */
export function createTestConfig(dir: string, repoPath: string, { projects = [{}], ...overrides }: Record<string, unknown> & { projects?: Record<string, unknown>[] } = {}): Config {
  const budget = { reservePercent: 0, minRemainingPercent: 0 };
  const input = {
    enabled: false, pollSeconds: 60, idleMinutes: 30, maxWaitingPRs: null, runtimeMode: 'full-access', stateDir: join(dir, 'state'),
    models: [{ id: 'opus', name: 'Opus', model: { instanceId: 'claudeAgent', model: 'claude-opus-5' }, automatic: true }],
    quota: { maxAgeSeconds: 300, claude: { fiveHour: budget, weekly: budget, fable: budget }, codex: { weekly: budget } },
    t3: { url: 'http://127.0.0.1:3773', credentialFile: join(dir, 'unused') },
    tracker: { kind: 'kanvil', url: 'https://kanvil.example.test', workspaceId: 'workspace' },
    discovery: { promptFile: join(dir, 'discovery.md'), emptyCooldownHours: 24 }, factorySkill: join(dir, 'skill'),
    ...overrides,
    projects: projects.map(({ key = 'FIX', ...project }) => ({ name: key, key, enabled: true, trackerProjectId: key, runtimeProjectId: key, repoPath, githubRepo: `fixture/${key}`, baseBranch: 'main', readyStatuses: ['todo'], doneStatuses: ['done'], ...project })),
  };
  return configSchema.parse(Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)));
}

/** Saves `c` as the config `FORGE_CONFIG` names for this test, with the prompts it points to, and returns the file. */
export function installTestConfig(t: TestContext, dir: string, c: Config): string {
  for (const [file, text] of [[c.discovery.promptFile, 'Discover.'], [c.factorySkill, '# Software factory']]) if (!existsSync(file)) writeFileSync(file, text);
  const path = join(dir, 'config.jsonc'); writeFileSync(path, JSON.stringify(c));
  setEnv(t, 'FORGE_CONFIG', path);
  return path;
}

/** Puts `script` first on `PATH` as `gh`. The default lists no pull requests. */
export function installFakeGh(t: TestContext, dir: string, script = "#!/bin/sh\necho '[]'\n") {
  writeFileSync(join(dir, 'gh'), script, { mode: 0o755 });
  setEnv(t, 'PATH', `${dir}:${process.env.PATH}`);
}

/** The `usageLimits` a provider reports. `used` is one percentage for every window, or one per window ID; `fable` adds Claude's separate weekly allowance. */
export function quotaWindows({ driver = 'claudeAgent', used = 0, fable = false, checkedAt = Date.now() + 1000 }: { driver?: string; used?: number | Record<string, number>; fable?: boolean; checkedAt?: number } = {}) {
  const window = (id: string, minutes: number, resetHours: number) => ({ id, usedPercent: typeof used === 'number' ? used : used[id] ?? 0, windowDurationMins: minutes, resetsAt: new Date(Date.now() + resetHours * 3_600_000).toISOString() });
  const fiveHour = (id: string) => window(id, 300, 4), weekly = (id: string) => window(id, 10080, 24);
  return { checkedAt: new Date(checkedAt).toISOString(), windows: driver === 'codex' ? [weekly('primary')]
    : driver === 'antigravity' ? [fiveHour('gemini-5h'), weekly('gemini-weekly')]
    : [fiveHour('five_hour'), weekly('seven_day'), ...fable ? [weekly('seven_day_fable')] : []] };
}
