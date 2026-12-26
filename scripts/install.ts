import { appDir, controlAgent, installAgents, plistString as string, serviceArguments } from './launchd.ts';
import { webAgent } from './install-web.ts';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

import { commandOnPath, loadEnvironment } from '../src/env.ts';
import { commandPath, configPath, logPaths, removeOldCommand, serviceLabel } from '../src/names.ts';
loadEnvironment();

// Deploy only application files. User configuration, credentials, and job state are preserved.
// --with-web installs the web service in the same step, so a release copies the runtime and restarts the services once.
const withWeb = process.argv.includes('--with-web');
const app = appDir(), label = serviceLabel(), [log, errorLog] = logPaths();
const gh = commandOnPath('gh');
if (!gh) throw new Error('Install the GitHub CLI (gh) and put it on PATH before installing the service');
const path = [dirname(gh.path), dirname(process.execPath), join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
const scheduler = controlAgent(label, `<key>ProgramArguments</key><array>${serviceArguments(process.execPath, app, 'run').map(string).join('')}</array>
<key>WorkingDirectory</key>${string(app)}
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>
<key>EnvironmentVariables</key><dict><key>PATH</key>${string(path)}<key>FORGE_CONFIG</key>${string(configPath())}<key>NODE_NO_WARNINGS</key><string>1</string></dict>
<key>StandardOutPath</key>${string(log)}
<key>StandardErrorPath</key>${string(errorLog)}`);
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const launcher = `#!/bin/sh\nPATH=${quote(path)}\nexport PATH\nexec ${quote(process.execPath)} ${quote(join(app, 'src/main.ts'))} "$@"\n`;
await installAgents([scheduler, ...withWeb ? [webAgent()] : []], { runtime: true, files: [{ path: commandPath(), text: launcher, mode: 0o755 }] });
removeOldCommand();
console.log(`Installed ${label}${withWeb ? ' and the web service' : ''} at ${app}`);
