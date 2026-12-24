// The only place that knows both sets of names: Forge's, and those T3 Factory installations still use.
// Node's standard library only, so the DNS updater can load it from an installed runtime.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const current = "forge", previous = "t3-factory";

// Each FORGE_<key> setting, and the name it had before.
const oldSettings = {
  CONFIG: "T3_FACTORY_CONFIG",
  ENV: "T3_FACTORY_ENV",
  SERVICE_LABEL: "T3_FACTORY_SERVICE_LABEL",
  LOG_VERBOSE: "T3_FACTORY_LOG_VERBOSE",
  WEB_HOST: "FACTORY_WEB_HOST",
  WEB_PORT: "FACTORY_WEB_PORT",
  PUBLIC_ORIGIN: "FACTORY_PUBLIC_ORIGIN",
  AUTH_MODE: "FACTORY_AUTH_MODE",
  WEB_SESSION_SECRET: "FACTORY_WEB_SESSION_SECRET",
  HOSTNAME: "FACTORY_HOSTNAME",
  WEB_UPSTREAM: "FACTORY_WEB_UPSTREAM",
};

// The .env file to load. It is read before that file, so before adoptOldSettings can run.
export const envFile = () => process.env.FORGE_ENV ?? process.env[oldSettings.ENV];

// Gives each FORGE_ setting that is absent the value of its old name. Runs once .env is loaded, so every reader
// after it, including the Caddyfile, needs only the FORGE_ name.
export function adoptOldSettings() {
  for (const [key, old] of Object.entries(oldSettings))
    if (process.env[old] !== undefined) process.env[`FORGE_${key}`] ??= process.env[old];
}

// The data and the configuration folder, each under its Forge name and its old one.
export const dataFolders = () => folders(".local/share");
export const configFolders = () => folders(".config");
const folders = (parent: string) => ({ forge: join(homedir(), parent, current), old: join(homedir(), parent, previous) });

// An installation stays in its old folder until scripts/migrate-to-forge.ts moves it; a new one starts in the Forge folder.
const inUse = ({ forge, old }: ReturnType<typeof folders>) => existsSync(forge) || !existsSync(old) ? forge : old;
export const dataDir = () => inUse(dataFolders());
export const configDir = () => inUse(configFolders());
export const configPath = () => process.env.FORGE_CONFIG ?? join(configDir(), "config.jsonc");

// The launchd label of the scheduler, or of another service by its suffix, such as `web`.
export function serviceLabel(service?: string) {
  const label = [process.env.FORGE_SERVICE_LABEL ?? `local.${basename(dataDir())}`, ...service ? [service] : []].join(".");
  if (!/^[A-Za-z0-9.-]+$/.test(label)) throw new Error("Invalid service label");
  return label;
}
// The output and error logs of the scheduler, or of another service.
export const logPaths = (service?: string) => ["", "-error"].map(kind =>
  join(homedir(), "Library/Logs", `${[basename(dataDir()), ...service ? [service] : []].join("-")}${kind}.log`));

// The launcher the installer writes, and the old command it links to it.
export const commandPaths = () => [current, previous].map(name => join(homedir(), ".local/bin", name));

// New API tokens start with the first prefix. Only hashes are stored, so tokens with the old one cannot be converted.
export const tokenPrefixes = ["forge_", "t3f_"];
