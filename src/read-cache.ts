import { realpathSync } from 'node:fs';

export const commitKey = (repoPath: string, commit: string) => JSON.stringify([realpathSync(repoPath), commit]);

// Share pending reads and retain successful results in access order. Expiry starts on
// success. An evicted read can finish after its replacement without removing it.
export function sharedReads<T>(capacity: number, ttl = Infinity) {
  const entries = new Map<string, { pending: Promise<T>; expires: number }>();
  return (key: string, read: () => Promise<T>) => {
    const cached = entries.get(key);
    entries.delete(key);
    if (cached && cached.expires > Date.now()) {
      entries.set(key, cached);
      return cached.pending;
    }
    const entry = { pending: read(), expires: Infinity };
    entries.set(key, entry);
    if (entries.size > capacity) entries.delete(entries.keys().next().value!);
    const discard = () => { if (entries.get(key) === entry) entries.delete(key); };
    void entry.pending.then(ttl === 0 ? discard : () => { entry.expires = Date.now() + ttl; }, discard);
    return entry.pending;
  };
}

// Wire values are JSON. Freeze each new node once, retaining already-frozen entities
// across projection versions so readers can share them without copying the global state.
export function immutableProjection<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutableProjection(child);
    Object.freeze(value);
  }
  return value;
}
