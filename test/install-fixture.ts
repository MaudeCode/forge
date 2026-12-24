import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeEntries } from '../scripts/launchd.ts';

const checkout = join(import.meta.dirname, '..');

// A home folder and a checkout of this source. launchctl, plutil and gh are stand-ins, so no real service is touched.
export function machine(t: TestContext) {
  // Not the longer per-user folder: the path of a control socket inside must fit in 104 bytes.
  const dir = realpathSync(mkdtempSync('/tmp/forge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home'), root = join(dir, 'checkout'), bin = join(dir, 'bin');
  for (const path of [home, root, bin]) mkdirSync(path);
  for (const entry of runtimeEntries) {
    if (entry === 'node_modules') symlinkSync(join(checkout, entry), join(root, entry));
    else cpSync(join(checkout, entry), join(root, entry), { recursive: true });
  }
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('launchctl', '[ "$1" != print ]');
  stub('plutil', 'exit 0');
  stub('gh', 'echo https://github.com/example/repository');
  stub('caddy', 'env');
  const file = (path: string, text: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text, { mode: 0o600 }); return path; };
  const run = (command: string, args: string[], env: Record<string, string> = {}) =>
    spawnSync(command, args, { cwd: root, encoding: 'utf8', env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, NODE_NO_WARNINGS: '1', ...env } });
  const script = (name: string, env?: Record<string, string>) => {
    const result = run(process.execPath, [join(root, 'scripts', name)], env);
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    return result.stdout;
  };
  return { dir, home, root, stub, file, run, script };
}
export type Machine = ReturnType<typeof machine>;

export const dns = (m: Machine, folder: string) => m.file(join(m.home, folder, 'dns.json'), JSON.stringify({
  recordUrl: 'https://gateway.example.com/proxy/network/integration/v1/sites/11111111-1111-4111-8111-111111111111/dns/policies/22222222-2222-4222-8222-222222222222',
  hostname: 'factory.example.com', apiKeyFile: m.file(join(m.home, 'dns-key'), 'key'),
}));

export const settings = (prefix: { app: string; web: string }, values: { config?: string; label?: string }) => [
  ...values.config ? [`${prefix.app}CONFIG=${values.config}`] : [], ...values.label ? [`${prefix.app}SERVICE_LABEL=${values.label}`] : [],
  `${prefix.web}AUTH_MODE=pairing`, `${prefix.web}WEB_SESSION_SECRET=${'s'.repeat(32)}`,
].join('\n') + '\n';
export const oldKeys = { app: 'T3_FACTORY_', web: 'FACTORY_' }, newKeys = { app: 'FORGE_', web: 'FORGE_' };
export const oldFolders = ['.config/t3-factory', '.local/share/t3-factory'], newFolders = ['.config/forge', '.local/share/forge'];
