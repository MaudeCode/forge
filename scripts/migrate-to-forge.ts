// Moves an existing T3 Factory installation to the Forge folders, settings and services, or undoes such a move.
// See "Move an installation to Forge" in docs/operations.md. Remove it together with the old names in src/names.ts.
import { spawnSync } from "node:child_process";
import {
  accessSync, appendFileSync, chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { backup as backupDatabase, DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { loadConfig } from "../src/config.ts";
import { callControl } from "../src/control.ts";
import { envPath } from "../src/env.ts";
import { adoptOldSettings, commandPaths, configFolders, dataFolders, serviceLabel } from "../src/names.ts";
import { bootout, bootstrap, isLoaded } from "./launchd.ts";

// A failure whose message is safe to print. Any other error may quote a value from .env, so it goes only to the log.
class Problem extends Error {}

type Folder = { forge: string; old: string };
type Service = { name: string; label: string; plist: string; loaded: boolean };
// A copy in the backup. `inPlace` restores the content through a link the owner made; otherwise the path is replaced.
type Saved = { path: string; copy: string; mode: number; link?: string; inPlace: boolean };
// Everything a rollback needs, with every path as it was before the move.
type Move = { changed: boolean; folders: Folder[]; stateDir: string; rewritten: string[]; saved: Saved[]; oldServices: Service[]; newServices: Service[] };

const root = resolve(import.meta.dirname, ".."), domain = `gui/${process.getuid!()}`;
// In the order they are installed: the web installer lays down the runtime before the scheduler starts, and the
// deployer comes last because it may install a release at once.
const installers = { web: "install-web.ts", scheduler: "install.ts", dns: "install-dns.ts", deploy: "install-deploy.ts" };
const say = (text: string) => console.log(text);
const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);
const linkStat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const swap = (folders: Folder[]) => folders.map(({ forge, old }) => ({ forge: old, old: forge }));

// A path as it is once the folders have moved.
function moved(path: string, folders: Folder[]) {
  const folder = folders.find(({ old }) => within(path, old));
  return folder ? folder.forge + path.slice(folder.old.length) : path;
}
// Every mention of an old folder in a settings file, comments included. The rest of the text stays as it is.
function movePaths(text: string, folders: Folder[]) {
  for (const { old, forge } of folders)
    text = text.replace(new RegExp(`(?<![\\w.-])${old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-]|\\.\\w)`, "g"), () => forge);
  return text;
}
// The settings under their FORGE_ names with their values untouched. A FORGE_ setting already there wins over its old name.
function forgeSettings(text: string, label: string) {
  const present = parseEnv(text);
  text = text.replace(/^([ \t]*(?:export[ \t]+)?)(?:T3_)?FACTORY_(\w+)(?=[ \t]*=)/gm, (line, lead, name) => `FORGE_${name}` in present ? line : `${lead}FORGE_${name}`);
  const setting = /^([ \t]*(?:export[ \t]+)?FORGE_SERVICE_LABEL[ \t]*=).*$/gm;
  return setting.test(text) ? text.replace(setting, `$1${label}`) : `${text}${!text || text.endsWith("\n") ? "" : "\n"}FORGE_SERVICE_LABEL=${label}\n`;
}

function stateFolder(configFile: string) {
  try { return loadConfig(configFile).stateDir; } catch (error) { throw new Problem(`The scheduler configuration does not load: ${(error as Error).message}`); }
}
function openState(stateDir: string, readOnly = true) {
  const path = join(stateDir, "state.sqlite"), url = pathToFileURL(path);
  // Without a write-ahead log nobody has the database open, and reading it as immutable leaves no such files behind.
  if (readOnly && !existsSync(`${path}-wal`)) url.searchParams.set("immutable", "1");
  return existsSync(path) ? new DatabaseSync(url, { readOnly, timeout: 10_000 }) : undefined;
}
function activeJobs(stateDir: string) {
  using db = openState(stateDir);
  return db ? db.prepare("SELECT count(*) AS n FROM jobs WHERE json_extract(data, '$.state') NOT IN ('complete', 'dismissed')").get()!.n as number : 0;
}
// The stored report path of every run, by table and run ID.
function reportPaths(stateDir: string) {
  using db = openState(stateDir);
  const rows = (db ? ["jobs", "job_history"] : []).flatMap(table =>
    db!.prepare(`SELECT '${table} ' || id AS run, json_extract(data, '$.reportPath') AS path FROM ${table}`).all());
  return new Map(rows.filter(row => row.path).map(row => [row.run as string, row.path as string]));
}
function readable(path?: string) {
  try { accessSync(path!, constants.R_OK); return true; } catch { return false; }
}
function moveReportPaths(stateDir: string, folders: Folder[]) {
  using db = openState(stateDir, false);
  if (!db) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const table of ["jobs", "job_history"]) for (const { old, forge } of folders)
      db.prepare(`UPDATE ${table} SET data = json_set(data, '$.reportPath', :forge || substr(json_extract(data, '$.reportPath'), length(:old) + 1))
        WHERE substr(json_extract(data, '$.reportPath'), 1, length(:old)) = :old`).run({ old: `${old}/`, forge: `${forge}/` });
    db.exec("COMMIT");
  } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
}

const logFile = (backup: string) => join(backup, "migration.log"), moveFile = (backup: string) => join(backup, "move.json");
const record = (backup: string, move: Move) => writeFileSync(moveFile(backup), JSON.stringify(move, null, 2) + "\n", { mode: 0o600 });
// Says why a step failed, keeping what may quote a setting in the backup's log.
function explain(backup: string, error: unknown) {
  appendFileSync(logFile(backup), `${new Date().toISOString()} ${error instanceof Error ? error.stack : error}\n`, { mode: 0o600 });
  return `${error instanceof Problem ? error.message : "An unexpected error"}. Details: ${logFile(backup)}`;
}
async function unload({ name, label }: Service) {
  try { await bootout(domain, label); } catch (error) { throw new Problem(`launchd still has the ${name} service loaded`, { cause: error }); }
}

// Puts everything back. Each part looks at what is there, so a rollback that stopped half way can run again.
async function undo(backup: string) {
  const move: Move = JSON.parse(readFileSync(moveFile(backup), "utf8")), back = swap(move.folders);
  if (move.changed) {
    // Both schedulers must be gone before the folders move under them.
    for (const service of [...move.newServices, ...move.oldServices]) await unload(service);
    for (const { forge, old } of move.folders) {
      if (linkStat(old)?.isSymbolicLink() && readlinkSync(old) === forge) unlinkSync(old);
      if (!linkStat(old)) renameSync(forge, old);
      else if (linkStat(forge) && readdirSync(forge).length) throw new Problem(`${old} is in the way of the folder that belongs there`);
    }
    const app = join(dataFolders().old, "app"), oldApp = join(backup, "app");
    if (existsSync(oldApp)) {
      rmSync(join(backup, "app-forge"), { recursive: true, force: true });
      if (existsSync(app)) renameSync(app, join(backup, "app-forge"));
      renameSync(oldApp, app);
    }
    moveReportPaths(move.stateDir, back);
    for (const { path, copy } of move.saved.filter(({ path }) => move.rewritten.includes(path))) {
      // Settings changed since the move are kept; an untouched file gets its exact text back.
      const text = readFileSync(path, "utf8"), before = readFileSync(join(backup, copy), "utf8");
      writeFileSync(path, [before, movePaths(before, move.folders)].includes(text) ? before : movePaths(text, back));
    }
    for (const { plist } of move.newServices) rmSync(plist, { force: true });
    for (const command of commandPaths()) rmSync(command, { force: true });
    for (const { path, copy, mode, link, inPlace } of move.saved.filter(({ path }) => !move.rewritten.includes(path))) {
      if (!inPlace) rmSync(path, { force: true });
      if (link !== undefined) { symlinkSync(link, path); continue; }
      writeFileSync(path, readFileSync(join(backup, copy)), { mode });
      chmodSync(path, mode);
    }
    const active = activeJobs(move.stateDir);
    if (active) say(`${count(active, "run")} started after the move and will look for the Forge folder, which is gone. Check them in T3.`);
    record(backup, { ...move, changed: false });
  }
  for (const { name, label, plist } of move.oldServices.filter(service => service.loaded))
    // bootstrap waits for a service launchd is still removing. One it never let go of is still running.
    try { await bootstrap(domain, plist); } catch (error) { if (!isLoaded(domain, label)) throw new Problem(`The old ${name} service did not start`, { cause: error }); }
}

async function rollback(backup: string) {
  if (!existsSync(moveFile(backup))) throw new Problem("That folder is not a backup of a move to Forge");
  const move: Move = JSON.parse(readFileSync(moveFile(backup), "utf8"));
  const stateDir = existsSync(move.stateDir) ? move.stateDir : moved(move.stateDir, move.folders), active = activeJobs(stateDir);
  if (move.changed && active) throw new Problem(`${count(active, "run")} still active; finish or dismiss them first`);
  await undo(backup).catch(error => { throw new Problem(`The rollback stopped: ${explain(backup, error)}. Fix the cause, then run it again`); });
  say("The installation is back under its old names.");
}

async function migrate(apply: boolean, label: string) {
  // The installers get the caller's environment without its settings: they read the renamed ones from .env.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FORGE|T3_FACTORY|FACTORY)_/.test(key)));
  const data = dataFolders(), config = configFolders(), folders = [data, config].filter(({ old }) => existsSync(old));
  if (!existsSync(data.old) || linkStat(data.old)!.isSymbolicLink() && resolve(dirname(data.old), readlinkSync(data.old)) === data.forge)
    throw new Problem(`No T3 Factory installation to move: ${data.old} is missing or already a link to the Forge folder`);
  const taken = [data, config].find(({ forge }) => linkStat(forge) && !(statSync(forge, { throwIfNoEntry: false })?.isDirectory() && !readdirSync(forge).length));
  if (taken) throw new Problem(`${taken.forge} already exists with content`);
  const apart = folders.find(({ old, forge }) => statSync(old).dev !== statSync(dirname(forge)).dev);
  if (apart) throw new Problem(`${apart.old} is on another volume than ${dirname(apart.forge)}, so it cannot be renamed`);
  if (realpathSync(root) === realpathSync(data.old) || within(realpathSync(root), join(realpathSync(data.old), "app")))
    throw new Problem("Run this from a checkout of the release, not from the installed runtime, which it replaces");

  const envFiles = [...new Set([envPath, join(data.old, "app/.env")])].filter(path => existsSync(path));
  if (!envFiles.length) throw new Problem("No .env file was found; name the installation's with FORGE_ENV");
  process.loadEnvFile(envFiles[0]);
  adoptOldSettings();
  const describe = (forge: boolean) => Object.keys(installers).map(name => {
    const label = serviceLabel(name === "scheduler" ? undefined : name);
    return { name, label, plist: join(homedir(), "Library/LaunchAgents", `${label}.plist`), loaded: !forge && isLoaded(domain, label) };
  });
  process.env.FORGE_SERVICE_LABEL ??= `local.${basename(data.old)}`;
  const oldServices = describe(false).filter(({ plist }) => existsSync(plist));
  process.env.FORGE_SERVICE_LABEL = label;
  const newServices = describe(true).filter(({ name }) => oldServices.some(service => service.name === name));
  // Without this, a wrong .env would leave the real scheduler running beside the new one.
  if (!oldServices.some(({ name }) => name === "scheduler")) throw new Problem("The label in .env has no installed scheduler service; name the installation's .env with FORGE_ENV");
  if (newServices.some(({ label, plist }) => !oldServices.some(old => old.label === label) && (existsSync(plist) || isLoaded(domain, label))))
    throw new Problem(`A service is already installed as ${label}`);
  const configFile = process.env.FORGE_CONFIG ?? join(config.old, "config.jsonc");
  if (!existsSync(configFile)) throw new Problem("The scheduler configuration that .env selects does not exist");
  const stateDir = stateFolder(configFile), newStateDir = moved(stateDir, folders);
  const rewritten = [configFile, join(config.old, "dns.json")].filter(path => existsSync(path));
  const busy = () => { const n = activeJobs(stateDir); return n ? `${count(n, "run")} still active; let them finish or dismiss them first` : ""; };

  const backup = `${data.forge}-migration-${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}`;
  const move: Move = { changed: false, folders, stateDir, rewritten, saved: [], oldServices, newServices };
  const names = oldServices.map(({ name }) => name).join(", ");
  let reports: string[] = [];
  const steps: [title: string, run: () => Promise<void> | void][] = [
    [`Unload the old services (${names}) and wait until launchd has removed each`, async () => {
      // The deployer first, so that it does not install a release meanwhile.
      for (const service of oldServices.toReversed()) await unload(service);
      if (busy()) throw new Problem(busy());
      if (await callControl(stateDir, { type: "health" }, 5_000)) throw new Problem("A scheduler that launchd does not manage is still running");
    }],
    [`Save the database, .env, ${rewritten.map(path => basename(path)).join(", ")} and the old service definitions in ${backup}`, async () => {
      const save = (path: string, inPlace: boolean) => {
        const stat = linkStat(path), copy = `${move.saved.length}-${basename(path)}`;
        if (!stat) return;
        const link = !inPlace && stat.isSymbolicLink() ? readlinkSync(path) : undefined;
        if (link === undefined) writeFileSync(join(backup, copy), readFileSync(path), { mode: 0o600 });
        move.saved.push({ path, copy, mode: (statSync(path, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777, link, inPlace });
      };
      for (const path of [...envFiles, ...rewritten]) save(path, true);
      for (const path of [...oldServices.map(({ plist }) => plist), ...commandPaths()]) save(path, false);
      using db = openState(stateDir);
      if (db) { await backupDatabase(db, join(backup, "state.sqlite")); chmodSync(join(backup, "state.sqlite"), 0o600); }
      reports = [...reportPaths(stateDir)].filter(([, path]) => readable(path)).map(([run]) => run);
      move.changed = true;
      record(backup, move);
    }],
    [`Rename ${folders.map(({ old, forge }) => `${old} to ${forge}`).join(" and ")}, then change those paths in the stored report paths, ${rewritten.map(path => basename(path)).join(" and ")}`, () => {
      for (const { old, forge } of folders) renameSync(old, forge);
      moveReportPaths(newStateDir, folders);
      for (const path of rewritten.map(path => moved(path, folders))) writeFileSync(path, movePaths(readFileSync(path, "utf8"), folders));
    }],
    ["Leave a link at each old folder, so that sessions already running can still write their reports", () => {
      for (const { old, forge } of folders) symlinkSync(forge, old);
      const paths = reportPaths(newStateDir), lost = reports.filter(run => !readable(paths.get(run))).length;
      if (lost) throw new Problem(`${count(lost, "report")} no longer open`);
    }],
    [`Rename the T3_FACTORY_ and FACTORY_ settings in ${count(envFiles.length, ".env file")} to FORGE_, and set FORGE_SERVICE_LABEL to ${label}`, () => {
      for (const path of envFiles.map(path => moved(path, folders))) writeFileSync(path, forgeSettings(readFileSync(path, "utf8"), label));
    }],
    [`Install and start the services as ${label} (${names}), delete the old definitions, and check that the scheduler answers`, async () => {
      const app = join(data.forge, "app"), log = openSync(logFile(backup), "a", 0o600);
      for (const { plist } of oldServices) rmSync(plist);
      // The old runtime waits in the backup; the installers write a new one, starting from its .env.
      if (existsSync(app)) renameSync(app, join(backup, "app"));
      mkdirSync(app, { mode: 0o700 });
      if (existsSync(join(backup, "app/.env"))) writeFileSync(join(app, ".env"), readFileSync(join(backup, "app/.env")), { mode: 0o600 });
      const env = { ...inherited, FORGE_ENV: moved(envFiles[0], folders), FORGE_CONFIG: moved(configFile, folders) };
      try {
        for (const { name } of newServices) {
          const { status } = spawnSync(process.execPath, [join(root, "scripts", installers[name as keyof typeof installers])], { cwd: root, env, stdio: ["ignore", log, log] });
          if (status !== 0) throw new Problem(`The ${name} installer failed`);
          if (name === "scheduler" && !await answers(newStateDir)) throw new Problem("The new scheduler does not answer");
        }
      } finally { closeSync(log); }
    }],
  ];

  if (!apply) {
    say("Dry run: nothing is changed. --apply would do this, and undo it all if a step fails:");
    steps.forEach(([title], index) => say(`${index + 1}. ${title}`));
    if (busy()) say(`It would refuse now: ${busy()}`);
    return;
  }
  if (busy()) throw new Problem(busy());
  let interrupted = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => { interrupted = true; });
  mkdirSync(backup, { mode: 0o700 });
  record(backup, move);
  say(`Backup: ${backup}`);
  try {
    for (const [index, [title, run]] of steps.entries()) {
      say(`${index + 1}. ${title}`);
      await run();
      if (interrupted) throw new Problem("Interrupted");
    }
  } catch (error) {
    say(`Failed: ${explain(backup, error)}`);
    await undo(backup).catch(error => { throw new Problem(`The rollback stopped: ${explain(backup, error)}. Fix the cause, then run --rollback ${backup}`); });
    throw new Problem("Nothing was moved: the old folders, settings and services are back");
  }
  // A value stays as it was, even one that is a path into an old folder.
  const linked = Object.entries(parseEnv(readFileSync(moved(envFiles[0], folders), "utf8"))).filter(([, value]) => folders.some(({ old }) => within(value!, old))).map(([key]) => key);
  if (linked.length) say(`${linked.join(", ")} in .env still names an old folder and works through its link. Change it before you remove the links.`);
  say(`Done. To undo it: node scripts/migrate-to-forge.ts --rollback ${backup}`);
}

// launchd restarts a scheduler that exits only after 30 seconds, so give it one restart.
async function answers(stateDir: string) {
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await delay(500))
    if ((await callControl(stateDir, { type: "health" }, 5_000))?.code === 0) return true;
  return false;
}

const usage = "Usage: node scripts/migrate-to-forge.ts [--dry-run | --apply] [--label LABEL], or --rollback BACKUP";
try {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean" }, apply: { type: "boolean" }, label: { type: "string" }, rollback: { type: "string" } } });
  if ([values["dry-run"], values.apply, values.rollback !== undefined].filter(Boolean).length > 1 || (values.rollback !== undefined && values.label)) throw new Problem(usage);
  const label = values.label ?? `local.${basename(dataFolders().forge)}`;
  if (!/^[A-Za-z0-9.-]+$/.test(label)) throw new Problem("Invalid service label");
  await (values.rollback !== undefined ? rollback(resolve(values.rollback)) : migrate(!!values.apply, label));
} catch (error) {
  console.error(error instanceof Problem ? error.message : (error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS") ? usage
    : `Stopped before any change by an unexpected error: ${(error as NodeJS.ErrnoException).code ?? (error as Error).name}`);
  process.exitCode = 1;
}
