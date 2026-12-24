// Forge's names, and what is left of its earlier ones: finding an installation that never moved, and hiding its tokens in logs.
// Node's standard library only, so install-release can run it before npm ci and the DNS updater from an installed runtime.
import { existsSync, lstatSync, readlinkSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const current = "forge", previous = "t3-factory";
const dataFolder = (name: string) => join(homedir(), ".local/share", name), command = (name: string) => join(homedir(), ".local/bin", name);

export const dataDir = () => dataFolder(current);
export const configDir = () => join(homedir(), ".config", current);
export const configPath = () => process.env.FORGE_CONFIG ?? join(configDir(), "config.jsonc");

// The launchd label of the scheduler, or of another service by its suffix, such as `web`.
export function serviceLabel(service?: string) {
  const label = [process.env.FORGE_SERVICE_LABEL ?? `local.${current}`, ...service ? [service] : []].join(".");
  if (!/^[A-Za-z0-9.-]+$/.test(label)) throw new Error("Invalid service label");
  return label;
}
// The output and error logs of the scheduler, or of another service.
export const logPaths = (service?: string) => ["", "-error"].map(kind =>
  join(homedir(), "Library/Logs", `${[current, ...service ? [service] : []].join("-")}${kind}.log`));

// The launcher the installer writes.
export const commandPath = () => command(current);
// Deletes the old command where v0.45.0 linked it to the launcher. Anything else under that name is not Forge's.
export function removeOldCommand() {
  const path = command(previous);
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(path) === basename(commandPath())) rmSync(path);
}

// Ends the process when the only installation here is one v0.45.0 has not moved. Going on would start Forge with an
// empty state, which could dispatch that installation's tickets again. The installer always made the data folder, and
// the move leaves a link there beside the Forge one.
export function refuseOldInstallation() {
  const old = dataFolder(previous);
  if (!existsSync(old) || existsSync(dataDir())) return;
  console.error(`${old} holds an installation from before Forge had its name, and this version cannot read it. Nothing was changed. Install v0.45.0, run its move command (node scripts/migrate-to-forge.ts --apply), then install this version.`);
  process.exit(1);
}
if (import.meta.main) refuseOldInstallation();

// API tokens start with the first prefix. One with the retired prefix no longer works, but logs still hide it.
export const tokenPrefix = "forge_", retiredTokenPrefix = "t3f_";
