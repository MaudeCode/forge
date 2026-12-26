type Path = (string | number)[];
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
// Legacy connector keys and the paths and values that replace them when reading or saving JSONC.
export function legacyConfigKeys(value: unknown): [from: Path, to: Path, value: unknown][] {
  if (!isRecord(value)) return [];
  const moves: [Path, Path, unknown][] = [];
  const move = (at: Path, row: Record<string, unknown>, from: string, to: string, map = (v: unknown) => v) => { if (from in row && !(to in row)) moves.push([[...at, from], [...at, to], map(row[from])]); };
  move([], value, 't3', 'runtime', v => isRecord(v) ? { kind: 't3', ...v } : v);
  move([], value, 'kanvil', 'tracker', v => isRecord(v) ? { kind: 'kanvil', ...v } : v);
  if (Array.isArray(value.projects)) value.projects.forEach((p, i) => {
    if (!isRecord(p)) return;
    move(['projects', i], p, 't3Id', 'runtimeProjectId');
    move(['projects', i], p, 'kanvilId', 'trackerProjectId');
    move(['projects', i], p, 'kanvilWorkspaceId', 'trackerWorkspaceId');
    if (isRecord(p.inbox)) move(['projects', i, 'inbox'], p.inbox, 'kanvilId', 'trackerProjectId');
  });
  return moves;
}
// Read existing files without editing them.
export function migrateConfigKeys(value: unknown): unknown {
  const moves = legacyConfigKeys(value);
  if (!moves.length) return value;
  const copy = structuredClone(value);
  const at = (path: Path) => path.reduce<any>((row, key) => row[key], copy);
  for (const [from, to, moved] of moves) { delete at(from.slice(0, -1))[from.at(-1)!]; at(to.slice(0, -1))[to.at(-1)!] = moved; }
  return copy;
}
