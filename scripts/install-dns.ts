import { accessSync, cpSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { execFileSync } from "node:child_process";
import { bootout, bootstrap, plistString as string, writeAgent } from "./launchd.ts";
import { readDnsApiKey, readDnsConfig } from "./update-dns.ts";
import { loadEnvironment } from "../src/env.ts";
import { configDir, dataDir, logPaths, serviceLabel } from "../src/names.ts";

loadEnvironment();
const userDir = homedir(), app = join(dataDir(), "app");
const configPath = process.argv[2] ?? join(configDir(), "dns.json");
if (!isAbsolute(configPath)) throw new Error("Use an absolute DNS configuration path");
const config = readDnsConfig(configPath);
readDnsApiKey(config.apiKeyFile);
// Like install-web, use the existing installed runtime and its dependencies.
accessSync(join(app, "node_modules/zod/package.json"));
const label = serviceLabel("dns"), [log, errorLog] = logPaths("dns");
const domain = `gui/${process.getuid!()}`;
const plist = join(userDir, "Library/LaunchAgents", `${label}.plist`);
await bootout(domain, label);
mkdirSync(join(app, "scripts"), { recursive: true });
for (const file of ["scripts/update-dns.ts", "src/names.ts"]) cpSync(join(import.meta.dirname, "..", file), join(app, file));
mkdirSync(dirname(plist), { recursive: true });
mkdirSync(join(userDir, "Library/Logs"), { recursive: true });
writeAgent(plist, `<key>Label</key>${string(label)}
<key>ProgramArguments</key><array>${[process.execPath, join(app, "scripts/update-dns.ts"), configPath].map(string).join("")}</array>
<key>WorkingDirectory</key>${string(app)}
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>30</integer>
<key>EnvironmentVariables</key><dict><key>NODE_NO_WARNINGS</key><string>1</string>${process.env.NODE_EXTRA_CA_CERTS ? `<key>NODE_EXTRA_CA_CERTS</key>${string(process.env.NODE_EXTRA_CA_CERTS)}` : ""}</dict>
<key>StandardOutPath</key>${string(log)}
<key>StandardErrorPath</key>${string(errorLog)}`);
execFileSync("plutil", ["-lint", plist], { stdio: "inherit" });
await bootstrap(domain, plist);
console.log("Factory DNS updater installed.");
