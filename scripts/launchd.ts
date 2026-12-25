import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { envPath } from "../src/env.ts";
import { configPath, dataDir, serviceLabel } from "../src/names.ts";
import { gitVersion } from "../src/version.ts";

// launchd acknowledges bootout before it has finished removing the old service,
// so both helpers wait up to this long for it to settle.
const settleMs = 15_000;

function launchctl(...args: string[]) {
  try {
    return execFileSync("launchctl", args, { encoding: "utf8", stdio: "pipe" });
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
    throw new Error(`launchctl ${args.join(" ")}: ${stderr || (error as Error).message}`);
  }
}

function isLoaded(domain: string, label: string) {
  try {
    launchctl("print", `${domain}/${label}`);
    return true;
  } catch {
    return false;
  }
}

// Whether this process descends from the service's own, so that unloading the service would end it. Read from launchd and
// the process tree because macOS resets XPC_SERVICE_NAME in every process a service starts.
function startedBy(domain: string, label: string) {
  if (!isLoaded(domain, label)) return false;
  const service = Number(/^\s*pid = (\d+)$/m.exec(launchctl("print", `${domain}/${label}`))?.[1]);
  for (let pid = process.pid; pid > 1; pid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" })))
    if (pid === service) return true;
  return false;
}

export async function bootout(domain: string, label: string) {
  const service = `${domain}/${label}`;
  try {
    launchctl("bootout", service);
  } catch {
    // Not loaded; the first install.
  }
  for (const deadline = Date.now() + settleMs; Date.now() < deadline; await setTimeout(250)) {
    if (!isLoaded(domain, label)) return;
  }
  // Installing over a service that is still running would replace its files under it.
  throw new Error(`launchd did not unload ${service} within ${settleMs / 1000} seconds`);
}

export async function bootstrap(domain: string, plist: string) {
  for (let delay = 250, deadline = Date.now() + settleMs; ; delay = Math.min(delay * 2, 2_000)) {
    try {
      launchctl("bootstrap", domain, plist);
      return;
    } catch (error) {
      const wait = Math.min(delay, deadline - Date.now());
      if (wait <= 0) throw error;
      await setTimeout(wait);
    }
  }
}

export const plistString = (value: string) =>
  `<string>${value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</string>`;

// The scheduler's live heap measured ~260 MB after a full GC (2026-11-24). Under Node's ~4 GB default V8 rarely ran a
// full mark-compact and the process idled at 2-3 GB RSS of garbage; about 4x the live set forces regular collections.
const schedulerHeapLimitMb = 1024;

// The scheduler LaunchAgent's command line. The heap limit is a flag rather than NODE_OPTIONS so it binds this process alone.
export const schedulerArguments = (node: string, app: string) =>
  [node, `--max-old-space-size=${schedulerHeapLimitMb}`, join(app, "src/main.ts"), "run"];

// A LaunchAgent to install: its label and its definition.
export type Agent = { label: string; definition: string };

// Defines a LaunchAgent around `body`, the keys inside its top-level dict other than Label.
export const agent = (label: string, body: string): Agent => ({ label, definition: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${plistString(label)}
${body}
</dict></plist>\n` });

// These long-lived control-plane agents serve interactive state and deadline-bound RPCs.
export function controlAgent(label: string, body: string) {
  if (/<key>\s*ProcessType\s*<\/key>/.test(body)) throw new Error('The control-agent writer owns ProcessType');
  return agent(label, `<key>ProcessType</key><string>Interactive</string>\n${body}`);
}

// Everything an installer deploys to the shared runtime directory. Configuration, credentials and job state live elsewhere.
export const runtimeEntries = ["src", "web", "prompts", "scripts", "deploy", "node_modules", "package.json", "package-lock.json", "README.md", "docs", "LICENSE", "SECURITY.md", "config.example.jsonc", ".env.example"];

export const appDir = () => join(dataDir(), "app");

// Copies the runtime into a sibling directory while the services still run, so a failed copy changes nothing, then
// unloads them and swaps the whole directory, putting the previous one back if the new one cannot take its place.
// Links are copied as written: npm's relative node_modules/.bin links keep pointing inside the runtime instead of into a
// checkout that may later be removed. `env` becomes the private .env; without it the installed one is kept.
export async function installRuntime(root: string, app: string, unload: () => Promise<void>, env?: string) {
  const parent = dirname(app), name = basename(app), secrets = env ?? (existsSync(join(app, ".env")) ? join(app, ".env") : undefined);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(parent, `${name}.staging-`)), previous = `${app}.prev-${staging.slice(-6)}`;
  try {
    for (const entry of runtimeEntries) cpSync(join(root, entry), join(staging, entry), { recursive: true, verbatimSymlinks: true });
    if (secrets) { cpSync(secrets, join(staging, ".env")); chmodSync(join(staging, ".env"), 0o600); }
    // The runtime has no .git, so the version the web app shows is recorded here; a checkout without Git leaves none.
    const version = gitVersion(root);
    if (version) writeFileSync(join(staging, "VERSION"), `${version}\n`);
    await unload();
    const replaces = existsSync(app);
    if (replaces) renameSync(app, previous);
    try {
      renameSync(staging, app);
    } catch (error) {
      if (replaces) renameSync(previous, app);
      throw error;
    }
    // Also clears what an interrupted install left behind.
    for (const entry of readdirSync(parent)) if (entry.startsWith(`${name}.staging-`) || entry.startsWith(`${name}.prev-`)) rmSync(join(parent, entry), { recursive: true, force: true });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

// Installs LaunchAgents, and any other files that belong to them, as one step. Everything that can be refused is written
// and checked beside its final path first, so a refusal leaves the running services and their files alone. With `runtime`,
// also replaces the installed runtime with this checkout's, unloading every loaded service that runs from it. Services
// that were loaded are started again even when the install fails.
export async function installAgents(agents: Agent[], { files = [], runtime = false }: { files?: { path: string; text: string; mode: number }[]; runtime?: boolean } = {}) {
  if (runtime && !existsSync(configPath())) throw new Error("Create the configuration and T3 credential before installing the service");
  const domain = `gui/${process.getuid!()}`, plist = (label: string) => join(homedir(), "Library/LaunchAgents", `${label}.plist`);
  // The deployer runs install-release itself, and unloading it would end this install. It is safe to leave loaded: it has
  // read its whole program, and launchd starts the next one from the new runtime.
  const deployer = serviceLabel("deploy"), sharing = [serviceLabel(), serviceLabel("web"), serviceLabel("dns"), deployer]
    .filter(label => label !== deployer || !startedBy(domain, deployer));
  const installing = agents.map(({ label }) => label), restart = new Set<string>(), failures: unknown[] = [];
  const staged = [...agents.map(({ label, definition }) => ({ path: plist(label), text: definition, mode: 0o600 })), ...files]
    .map(file => ({ ...file, temporary: `${file.path}.staged-${process.pid}` }));
  const unload = async () => {
    for (const label of runtime ? sharing : installing) if (isLoaded(domain, label)) {
      restart.add(label);
      await bootout(domain, label);
    }
  };
  mkdirSync(join(homedir(), "Library/Logs"), { recursive: true });
  try {
    for (const { path, text, mode, temporary } of staged) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(temporary, text, { mode });
      chmodSync(temporary, mode);
      if (path.endsWith(".plist")) execFileSync("plutil", ["-lint", temporary], { stdio: "inherit" });
    }
    if (runtime) await installRuntime(resolve(import.meta.dirname, ".."), appDir(), unload, existsSync(envPath) ? envPath : undefined);
    else await unload();
    for (const { path, temporary } of staged) renameSync(temporary, path);
    for (const label of installing) restart.add(label);
  } catch (error) {
    failures.push(error);
  } finally {
    for (const { temporary } of staged) rmSync(temporary, { force: true });
  }
  for (const label of runtime ? sharing : installing) if (restart.has(label)) try {
    if (!isLoaded(domain, label)) await bootstrap(domain, plist(label));
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 1) throw new AggregateError(failures, failures.map(error => (error as Error).message).join("\n"));
  if (failures.length) throw failures[0];
}
