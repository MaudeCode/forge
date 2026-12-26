import { appDir, controlAgent, installAgents, serviceArguments, plistString as string } from "./launchd.ts";
import { dirname } from "node:path";
import { webSettings } from "../src/web.ts";
import { loadEnvironment } from "../src/env.ts";
import { logPaths, serviceLabel } from "../src/names.ts";

// The web service's LaunchAgent; refuses web settings it could not start with.
export function webAgent() {
  webSettings();
  const app = appDir(), [log, errorLog] = logPaths("web");
  const path = `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  return controlAgent(serviceLabel("web"), `<key>ProgramArguments</key><array>${serviceArguments(process.execPath, app, "web").map(string).join("")}</array>
<key>WorkingDirectory</key>${string(app)}
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
<key>EnvironmentVariables</key><dict><key>PATH</key>${string(path)}<key>NODE_NO_WARNINGS</key><string>1</string></dict>
<key>StandardOutPath</key>${string(log)}
<key>StandardErrorPath</key>${string(errorLog)}`);
}

if (import.meta.main) {
  loadEnvironment();
  await installAgents([webAgent()], { runtime: true });
  console.log("Forge web service installed.");
}
