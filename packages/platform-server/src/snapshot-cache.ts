import { dataIdentityKey, type DataIdentity } from "@riic/contracts/api";

type Entry<T> = { owner: string; expiresAt: number; task: Promise<T> };

export class SnapshotCapacityError extends Error {
  constructor() { super("Snapshot reads are at capacity"); }
}

export interface SnapshotCacheOptions<T> {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
  resolveTtlMs?: (value: T) => number;
}

/** Bounded, process-local snapshots. Failed or invalidated reads never repopulate the cache. */
export function createSnapshotCache<T>({
  ttlMs = 30_000,
  maxEntries = 100,
  now = () => Date.now(),
  resolveTtlMs,
}: SnapshotCacheOptions<T> = {}) {
  const entries = new Map<string, Entry<T>>();
  return {
    read(identity: DataIdentity, load: () => Promise<T>, force = false): Promise<T> {
      const key = dataIdentityKey(identity);
      const previous = entries.get(key);
      if (previous && (previous.expiresAt === Infinity || !force && previous.expiresAt > now())) return previous.task.then(value => structuredClone(value));
      for (const [id, entry] of entries) if (entry.expiresAt <= now()) entries.delete(id);
      // Evict completed values, never an in-flight task: every admitted identity keeps coalescing.
      for (const [id, entry] of entries) {
        if (entries.size < maxEntries) break;
        if (entry.expiresAt !== Infinity) entries.delete(id);
      }
      if (entries.size >= maxEntries) return Promise.reject(new SnapshotCapacityError());
      const entry: Entry<T> = { owner: identity.userId, expiresAt: Infinity, task: Promise.resolve().then(load) };
      entries.set(key, entry);
      entry.task = entry.task.then(value => {
        const cloned = structuredClone(value);
        const resolvedTtl = resolveTtlMs ? resolveTtlMs(value) : ttlMs;
        const effectiveTtl = Number.isFinite(resolvedTtl) ? Math.max(0, resolvedTtl) : ttlMs;
        if (effectiveTtl <= 0) {
          if (entries.get(key) === entry) entries.delete(key);
          entry.expiresAt = now();
        } else {
          entry.expiresAt = now() + effectiveTtl;
        }
        return cloned;
      }).catch(error => {
        if (entries.get(key) === entry) entries.delete(key);
        throw error;
      });
      return entry.task.then(value => structuredClone(value));
    },
    invalidateOwner(userId: string) {
      for (const [key, entry] of entries) if (entry.owner === userId) entries.delete(key);
    },
  };
}
