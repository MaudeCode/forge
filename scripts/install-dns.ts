import { accessSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { agent, appDir, installAgents, plistString as string } from "./launchd.ts";
import { readDnsApiKey, readDnsConfig } from "./update-dns.ts";
import { loadEnvironment } from "../src/env.ts";
import { configDir, logPaths, serviceLabel } from "../src/names.ts";

loadEnvironment();
const app = appDir(), script = join(app, "scripts/update-dns.ts");
const configPath = process.argv[2] ?? join(configDir(), "dns.json");
if (!isAbsolute(configPath)) throw new Error("Use an absolute DNS configuration path");
const config = readDnsConfig(configPath);
readDnsApiKey(config.apiKeyFile);
// The updater imports these from the installed runtime, which other services are running from, so only its own script is replaced.
for (const file of ["node_modules/zod/package.json", "src/names.ts"]) accessSync(join(app, file));
const [log, errorLog] = logPaths("dns");
await installAgents([agent(serviceLabel("dns"), `<key>ProgramArguments</key><array>${[process.execPath, script, configPath].map(string).join("")}</array>
<key>WorkingDirectory</key>${string(app)}
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>30</integer>
<key>EnvironmentVariables</key><dict><key>NODE_NO_WARNINGS</key><string>1</string>${process.env.NODE_EXTRA_CA_CERTS ? `<key>NODE_EXTRA_CA_CERTS</key>${string(process.env.NODE_EXTRA_CA_CERTS)}` : ""}</dict>
<key>StandardOutPath</key>${string(log)}
<key>StandardErrorPath</key>${string(errorLog)}`)], { files: [{ path: script, text: readFileSync(join(import.meta.dirname, "update-dns.ts"), "utf8"), mode: 0o644 }] });
console.log("Forge DNS updater installed.");
