// The existing request record is shared by web, CLI, native submissions and the scheduler.
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Operation } from './store-types.ts';

export type { Operation } from './store-types.ts';

function operationPath(stateDir: string, id: string) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Invalid request ID');
  return join(stateDir, 'web-requests', `${id}.json`);
}
export function readOperation(stateDir: string, id: string): Operation | undefined {
  const path = operationPath(stateDir, id);
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
// Readers see the old file or the whole new one, and writers of the same path never share a temporary file.
// `exclusive` fails when the path already exists. A new inode is unindexed before publication, so a crash can only add a recovery read.
export function writeAtomic(path: string, text: string, { mode = 0o600, exclusive = false }: { mode?: number; exclusive?: boolean } = {}) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let moved = false;
  try {
    writeFileSync(temporary, text, { mode, flag: 'wx' });
    if (exclusive) linkSync(temporary, path);
    else { renameSync(temporary, path); moved = true; }
  } finally { if (!moved) rmSync(temporary, { force: true }); }
}

export function saveOperation(stateDir: string, operation: Operation, exclusive = false) {
  const path = operationPath(stateDir, operation.id);
  mkdirSync(join(stateDir, 'web-requests'), { recursive: true, mode: 0o700 });
  writeAtomic(path, JSON.stringify(operation), { exclusive });
}

const RETENTION_MS = 24 * 3_600_000;
function operationFile(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return;
  return { stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'), modified: Number(stat.mtimeMs) };
}

// Keep the complement of the recovery set. Unknown files, replacements and older writers are
// always checked. A missing or interrupted index rebuild costs one scan, never a lost request.
export function savedOperations(stateDir: string, recoveryOnly = false): Operation[] {
  const dir = join(stateDir, 'web-requests');
  if (!existsSync(dir)) return [];
  const index = join(dir, '.settled-v1');
  let known = new Map<string, string>();
  if (recoveryOnly && existsSync(index)) {
    try { known = new Map(JSON.parse(readFileSync(index, 'utf8'))); }
    catch { /* Rebuild from the authoritative records. */ }
  }
  const next = new Map<string, string>(), result: Operation[] = [];
  const cutoff = Date.now() - RETENTION_MS;
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9-]{36}\.json$/i.test(name)) continue;
    const path = join(dir, name), id = name.slice(0, -5);
    const file = recoveryOnly ? operationFile(path) : undefined;
    if (recoveryOnly && !file) continue; // Another opener may have pruned it.
    if (!file || known.get(name) !== file.stamp) {
      const record = readOperation(stateDir, id);
      if (!record) continue;
      if (record.id !== id) throw new Error('Operation ID differs from its filename');
      if (!file || (record.state !== 'done' && record.state !== 'failed')) { result.push(record); continue; }
    }
    // Age from the final write, not submission. Never prune a replacement on an old stamp.
    if (file.modified < cutoff) {
      if (operationFile(path)?.stamp === file.stamp) rmSync(path, { force: true });
    } else next.set(name, file.stamp);
  }
  if (recoveryOnly && (next.size !== known.size || [...next].some(([name, stamp]) => known.get(name) !== stamp))) {
    try { writeAtomic(index, JSON.stringify([...next])); }
    catch { /* The next opener checks any unindexed records again. */ }
  }
  return result;
}
