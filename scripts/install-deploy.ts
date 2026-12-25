import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { agent, appDir, installAgents, plistString as string } from "./launchd.ts";
import { envPath, loadEnvironment } from "../src/env.ts";
import { dataDir, logPaths, serviceLabel } from "../src/names.ts";

// Installs the LaunchAgent that deploys each new release tag; see scripts/deploy.ts.
loadEnvironment();
if (!existsSync(envPath)) throw new Error(`The deployer installs with ${envPath}; create it first`);
const state = dataDir(), app = appDir(), script = join(app, "scripts/deploy.ts");
const label = serviceLabel("deploy"), [log, errorLog] = logPaths("deploy");
// The HTTPS URL, so fetching needs no SSH agent inside launchd.
const repository = execFileSync("gh", ["repo", "view", "--json", "url", "--jq", ".url"], { encoding: "utf8" }).trim() + ".git";
await installAgents([agent(label, `<key>ProgramArguments</key><array>${[process.execPath, script, repository, join(state, "deploy/source"), join(state, "deploy/tag")].map(string).join("")}</array>
<key>WorkingDirectory</key>${string(app)}
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>300</integer>
<key>EnvironmentVariables</key><dict><key>PATH</key>${string(process.env.PATH ?? "/usr/bin:/bin")}<key>FORGE_ENV</key>${string(envPath)}<key>NODE_NO_WARNINGS</key><string>1</string></dict>
<key>StandardOutPath</key>${string(log)}
<key>StandardErrorPath</key>${string(errorLog)}`)], { files: [{ path: script, text: readFileSync(join(import.meta.dirname, "deploy.ts"), "utf8"), mode: 0o644 }] });
console.log(`Release deployer installed: ${label} installs each new release tag of ${repository}.`);
