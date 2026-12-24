import { bootout, bootstrap, installRuntime, plistString as string, schedulerArguments, writeControlAgent } from './launchd.ts';
import { mkdirSync, writeFileSync, chmodSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { loadEnvironment, envPath } from '../src/env.ts';
import { commandPaths, configPath, dataDir, logPaths, serviceLabel } from '../src/names.ts';
loadEnvironment();

// Deploy only application files. User configuration, credentials, and job state are preserved.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const home = homedir(), app = join(dataDir(), 'app');
const label = serviceLabel(), [log, errorLog] = logPaths(), domain = `gui/${process.getuid!()}`;
const plist = join(home, 'Library/LaunchAgents', `${label}.plist`);
const gh = execFileSync('/usr/bin/which', ['gh'], { encoding: 'utf8' }).trim();
const path = [dirname(gh), dirname(process.execPath), join(home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
const config = configPath();
if (!existsSync(config)) throw new Error('Create the configuration and T3 credential before installing the service');
// Checks run and the runtime is staged before the old service is unloaded, so a failed copy leaves it running.
await installRuntime(root, app, () => bootout(domain, label), existsSync(envPath) ? envPath : undefined);
mkdirSync(dirname(plist), { recursive: true });
mkdirSync(join(home, 'Library/Logs'), { recursive: true });
writeControlAgent(plist, `<key>Label</key>${string(label)}
<key>ProgramArguments</key><array>${schedulerArguments(process.execPath, app).map(string).join('')}</array>
<key>WorkingDirectory</key>${string(app)}
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>
<key>EnvironmentVariables</key><dict><key>PATH</key>${string(path)}<key>FORGE_CONFIG</key>${string(config)}<key>NODE_NO_WARNINGS</key><string>1</string></dict>
<key>StandardOutPath</key>${string(log)}
<key>StandardErrorPath</key>${string(errorLog)}
`);
const [bin, alias] = commandPaths();
mkdirSync(dirname(bin), { recursive: true });
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
// Removed first: writing through a link would overwrite the program it points to.
for (const file of [bin, alias]) rmSync(file, { force: true });
writeFileSync(bin, `#!/bin/sh\nPATH=${quote(path)}\nexport PATH\nexec ${quote(process.execPath)} ${quote(join(app, 'src/main.ts'))} "$@"\n`);
chmodSync(bin, 0o755);
symlinkSync(basename(bin), alias);
execFileSync('plutil', ['-lint', plist], { stdio: 'inherit' });
await bootstrap(domain, plist);
console.log(`Installed ${label} at ${app}`);
