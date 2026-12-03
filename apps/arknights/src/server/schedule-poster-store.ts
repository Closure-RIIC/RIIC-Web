import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, opendir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  readPosterFile,
  SchedulePosterClientError,
  serializePosterDocument,
  type SchedulePosterDocument,
} from "../schedule-poster-document.ts";

export const POSTER_MAX_COUNT = 300_000;
const POSTER_LOCK_FILE = ".poster-write.lock";
const POSTER_COUNT_FILE = ".poster-count";
const POSTER_COUNT_DIRTY_FILE = ".poster-count.dirty";
const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 10_000;

export type PosterStoreOptions = {
  directory?: () => string;
  maxCount?: number;
  countDirectory?: (dir: string) => Promise<number>;
  lockStaleMs?: number;
  lockTimeoutMs?: number;
  lockRenewIntervalMs?: number;
};

// Nitro releases run from .output. Keep shared snapshots outside a replaceable
// release directory; without an explicit path, preserve the local prototype.
const directory = () => {
  const posterStorage = process.env.SCHEDULE_POSTER_STORAGE_DIR?.trim();
  if (posterStorage) {
    if (!path.isAbsolute(posterStorage)) throw new Error("SCHEDULE_POSTER_STORAGE_DIR 必须是绝对路径。");
    return posterStorage;
  }
  const sharedStorage = process.env.BETA_STORAGE_DIR?.trim();
  if (sharedStorage) {
    if (!path.isAbsolute(sharedStorage)) throw new Error("BETA_STORAGE_DIR 必须是绝对路径。");
    return path.join(sharedStorage, "schedule-posters");
  }
  if (process.env.NODE_ENV === "production") throw new Error("请配置持久化作业目录 SCHEDULE_POSTER_STORAGE_DIR 或 BETA_STORAGE_DIR 后再使用作业码分享。");
  return path.join(process.cwd(), ".tmp", "schedule-posters");
};

export async function countPosterSnapshots(dir: string): Promise<number> {
  const handle = await opendir(dir);
  let count = 0;
  for await (const entry of handle) {
    if (entry.name.endsWith(".json") && entry.isFile()) count += 1;
  }
  return count;
}

type PosterLockInfo = {
  owner: string;
  expiresAt: number;
};

type LockOptions = {
  lockStaleMs: number;
  lockTimeoutMs: number;
  lockRenewIntervalMs: number;
};

async function readLockInfo(lockPath: string): Promise<{ missing: true } | { missing: false; info: PosterLockInfo | null }> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { owner?: unknown; expiresAt?: unknown };
    if (
      typeof parsed?.owner === "string"
      && parsed.owner.length > 0
      && typeof parsed?.expiresAt === "number"
      && Number.isFinite(parsed.expiresAt)
    ) {
      return { missing: false, info: { owner: parsed.owner, expiresAt: parsed.expiresAt } };
    }
    return { missing: false, info: null };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { missing: true };
    }
    return { missing: false, info: null };
  }
}

async function isCorruptOrEmptyLockStale(lockPath: string, lockStaleMs: number): Promise<boolean> {
  try {
    const info = await stat(lockPath);
    return Date.now() - info.mtimeMs > lockStaleMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    return false;
  }
}

async function tryReapExpiredLock(lockPath: string, reapPath: string, lockStaleMs: number, expectedOwner: string | null): Promise<boolean> {
  try {
    const handle = await open(reapPath, "wx", 0o600);
    await handle.close().catch(() => {});
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    if (await isCorruptOrEmptyLockStale(reapPath, lockStaleMs)) {
      await unlink(reapPath).catch(() => {});
    }
    return false;
  }
  try {
    const current = await readLockInfo(lockPath);
    if (current.missing) return true;
    if (current.info) {
      if (current.info.owner !== expectedOwner || Date.now() <= current.info.expiresAt) {
        return false;
      }
      await unlink(lockPath).catch(() => {});
      return true;
    }
    if (expectedOwner === null && await isCorruptOrEmptyLockStale(lockPath, lockStaleMs)) {
      await unlink(lockPath).catch(() => {});
      return true;
    }
    return false;
  } finally {
    await unlink(reapPath).catch(() => {});
  }
}

async function withDirectoryLock<T>(dir: string, options: LockOptions, fn: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true });
  const lockPath = path.join(dir, POSTER_LOCK_FILE);
  const reapPath = path.join(dir, `${POSTER_LOCK_FILE}.reap`);
  const owner = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + options.lockTimeoutMs;

  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ owner, expiresAt: Date.now() + options.lockStaleMs }), "utf8");
      } catch (writeError) {
        await handle.close().catch(() => {});
        await unlink(lockPath).catch(() => {});
        throw writeError;
      }
      await handle.close();

      const leaseState: {
        released: boolean;
        lockLost: boolean;
        activeRenew: Promise<void> | null;
      } = {
        released: false,
        lockLost: false,
        activeRenew: null,
      };
      const renewLock = async () => {
        if (leaseState.released || leaseState.lockLost) return;
        const current = await readLockInfo(lockPath);
        if (current.missing || current.info?.owner !== owner) {
          leaseState.lockLost = true;
          return;
        }
        if (leaseState.released || leaseState.lockLost) return;
        const tempLockPath = path.join(dir, `${POSTER_LOCK_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
        try {
          const payload: PosterLockInfo = { owner, expiresAt: Date.now() + options.lockStaleMs };
          await writeFile(tempLockPath, JSON.stringify(payload), { mode: 0o600 });
          if (leaseState.released || leaseState.lockLost) return;
          const recheck = await readLockInfo(lockPath);
          if (recheck.missing || recheck.info?.owner !== owner) {
            leaseState.lockLost = true;
            return;
          }
          await rename(tempLockPath, lockPath);
        } catch {
          // Transient rename/write error during renewal; next interval will retry.
        } finally {
          await unlink(tempLockPath).catch(() => {});
        }
      };

      const renewTimer = setInterval(() => {
        if (leaseState.released || leaseState.lockLost || leaseState.activeRenew) return;
        leaseState.activeRenew = renewLock().finally(() => {
          leaseState.activeRenew = null;
        });
      }, options.lockRenewIntervalMs);
      renewTimer.unref?.();

      try {
        return await fn();
      } finally {
        leaseState.released = true;
        clearInterval(renewTimer);
        if (leaseState.activeRenew) await leaseState.activeRenew.catch(() => {});
        const current = await readLockInfo(lockPath);
        if (!current.missing && current.info?.owner === owner) {
          await unlink(lockPath).catch(() => {});
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      const current = await readLockInfo(lockPath);
      if (current.missing) continue;
      if (current.info) {
        if (Date.now() > current.info.expiresAt) {
          if (await tryReapExpiredLock(lockPath, reapPath, options.lockStaleMs, current.info.owner)) {
            continue;
          }
        }
      } else if (await isCorruptOrEmptyLockStale(lockPath, options.lockStaleMs)) {
        if (await tryReapExpiredLock(lockPath, reapPath, options.lockStaleMs, null)) {
          continue;
        }
      }
      if (Date.now() >= deadline) throw new Error("Poster storage lock timeout", { cause: error });
      await delay(5 + Math.floor(Math.random() * 15));
    }
  }
}

async function hasDirtyCountFlag(dir: string): Promise<boolean> {
  try {
    await stat(path.join(dir, POSTER_COUNT_DIRTY_FILE));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw error;
  }
}

async function markDirtyCountFlag(dir: string): Promise<void> {
  await writeFile(
    path.join(dir, POSTER_COUNT_DIRTY_FILE),
    JSON.stringify({ pid: process.pid, at: Date.now() }),
    { mode: 0o600 },
  );
}

async function clearDirtyCountFlag(dir: string): Promise<void> {
  await unlink(path.join(dir, POSTER_COUNT_DIRTY_FILE)).catch((error) => {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  });
}

async function readStoredCount(dir: string): Promise<number | null> {
  try {
    const raw = await readFile(path.join(dir, POSTER_COUNT_FILE), "utf8");
    const parsed = JSON.parse(raw) as { count?: unknown };
    return Number.isInteger(parsed?.count) && (parsed.count as number) >= 0 ? (parsed.count as number) : null;
  } catch {
    return null;
  }
}

async function writeStoredCount(dir: string, count: number): Promise<void> {
  const tempPath = path.join(dir, `.poster-count.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  await writeFile(tempPath, JSON.stringify({ count }), { mode: 0o600 });
  await rename(tempPath, path.join(dir, POSTER_COUNT_FILE));
}

export function createPosterStore(options: PosterStoreOptions = {}) {
  const resolveDir = options.directory ?? directory;
  const maxCount = options.maxCount ?? POSTER_MAX_COUNT;
  const countDir = options.countDirectory ?? countPosterSnapshots;
  const lockStaleMs = options.lockStaleMs ?? LOCK_STALE_MS;
  const lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
  const lockRenewIntervalMs = options.lockRenewIntervalMs ?? Math.max(50, Math.floor(lockStaleMs / 3));

  async function savePosterSnapshot(doc: SchedulePosterDocument): Promise<string> {
    const content = serializePosterDocument(doc);
    const dir = resolveDir();
    return withDirectoryLock(dir, { lockStaleMs, lockTimeoutMs, lockRenewIntervalMs }, async () => {
      const isDirty = await hasDirtyCountFlag(dir);
      let currentCount = isDirty ? null : await readStoredCount(dir);
      if (currentCount === null) {
        currentCount = await countDir(dir);
        await writeStoredCount(dir, currentCount);
        await clearDirtyCountFlag(dir);
      }
      if (currentCount >= maxCount) {
        throw new SchedulePosterClientError("本地作业库已满，请使用文件分享。", 400);
      }
      await markDirtyCountFlag(dir);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const code = randomBytes(6).toString("hex");
        try {
          await writeFile(path.join(dir, `${code}.json`), content, { flag: "wx", mode: 0o600 });
          await writeStoredCount(dir, currentCount + 1);
          await clearDirtyCountFlag(dir);
          return code;
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "EEXIST" && attempt < 2) continue;
          throw error;
        }
      }
      throw new Error("生成作业码失败，请重试。");
    });
  }

  async function loadPosterSnapshot(code: string): Promise<SchedulePosterDocument> {
    if (!/^[a-f0-9]{12}$/.test(code)) throw new SchedulePosterClientError("作业码应为 12 位字母数字。", 400);
    return readPosterFile(await readFile(path.join(resolveDir(), `${code}.json`), "utf8"));
  }

  return { savePosterSnapshot, loadPosterSnapshot };
}

const defaultStore = createPosterStore();

export const savePosterSnapshot = defaultStore.savePosterSnapshot;
export const loadPosterSnapshot = defaultStore.loadPosterSnapshot;
