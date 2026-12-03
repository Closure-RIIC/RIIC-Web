import { randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, open, opendir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  readPosterFile,
  SchedulePosterClientError,
  serializePosterDocument,
  type SchedulePosterDocument,
} from "../schedule-poster-document.ts";

export const POSTER_MAX_COUNT = 300_000;
const POSTER_LOCK_DIR = ".poster-write.lock";
const POSTER_LOCK_REAP_FILE = ".poster-write.lock.reap";
const POSTER_COUNT_FILE = ".poster-count";
const POSTER_COUNT_DIRTY_FILE = ".poster-count.dirty";
const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 10_000;
const RENAME_BUSY_CODES = new Set(["EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "EBUSY", "ENOTDIR"]);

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

type LockLease = {
  assertValid: () => Promise<void>;
};

type LockEntryState =
  | { kind: "valid"; fileName: string; filePath: string; info: PosterLockInfo }
  | { kind: "corrupt"; fileName: string; filePath: string };

type DirectoryLockState =
  | { kind: "missing" }
  | { kind: "not-directory" }
  | { kind: "dir"; entries: LockEntryState[]; hasOtherFiles: boolean };

function ownerFileName(owner: string): string {
  return `owner-${owner}.json`;
}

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

async function isCorruptOrEmptyLockStale(targetPath: string, lockStaleMs: number): Promise<boolean> {
  try {
    const info = await stat(targetPath);
    return Date.now() - info.mtimeMs > lockStaleMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    return false;
  }
}

async function readDirectoryLockState(lockDir: string): Promise<DirectoryLockState> {
  let dirEntries;
  try {
    dirEntries = await readdir(lockDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { kind: "missing" };
    if (code === "ENOTDIR") return { kind: "not-directory" };
    throw error;
  }

  const entries: LockEntryState[] = [];
  let hasOtherFiles = false;
  for (const entry of dirEntries) {
    if (!entry.isFile() || !entry.name.startsWith("owner-") || !entry.name.endsWith(".json")) {
      hasOtherFiles = true;
      continue;
    }
    const filePath = path.join(lockDir, entry.name);
    const readResult = await readLockInfo(filePath);
    if (readResult.missing) continue;
    if (readResult.info && entry.name === ownerFileName(readResult.info.owner)) {
      entries.push({ kind: "valid", fileName: entry.name, filePath, info: readResult.info });
    } else {
      entries.push({ kind: "corrupt", fileName: entry.name, filePath });
    }
  }

  return { kind: "dir", entries, hasOtherFiles };
}

async function tryRemoveFile(targetPath: string): Promise<boolean> {
  try {
    await unlink(targetPath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT";
  }
}

async function tryRemoveEmptyDir(dirPath: string): Promise<boolean> {
  try {
    await rmdir(dirPath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT";
  }
}

async function isDirectoryLockReapable(state: DirectoryLockState, lockDir: string, lockStaleMs: number): Promise<boolean> {
  if (state.kind === "missing") return false;
  if (state.kind === "not-directory") {
    return isCorruptOrEmptyLockStale(lockDir, lockStaleMs);
  }
  if (state.entries.length === 0) {
    return isCorruptOrEmptyLockStale(lockDir, lockStaleMs);
  }
  const now = Date.now();
  for (const entry of state.entries) {
    if (entry.kind === "valid") {
      if (now <= entry.info.expiresAt) return false;
    } else if (!(await isCorruptOrEmptyLockStale(entry.filePath, lockStaleMs))) {
      return false;
    }
  }
  return true;
}

async function tryReapExpiredLock(lockDir: string, reapPath: string, lockStaleMs: number): Promise<boolean> {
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
    const state = await readDirectoryLockState(lockDir);
    if (state.kind === "missing") return true;
    if (state.kind === "not-directory") {
      if (!(await isCorruptOrEmptyLockStale(lockDir, lockStaleMs))) return false;
      return tryRemoveFile(lockDir);
    }

    if (state.entries.length === 0) {
      if (!(await isCorruptOrEmptyLockStale(lockDir, lockStaleMs))) return false;
      return tryRemoveEmptyDir(lockDir);
    }

    const now = Date.now();
    for (const entry of state.entries) {
      if (entry.kind === "valid") {
        if (now <= entry.info.expiresAt) return false;
      } else if (!(await isCorruptOrEmptyLockStale(entry.filePath, lockStaleMs))) {
        return false;
      }
    }

    for (const entry of state.entries) {
      if (!(await tryRemoveFile(entry.filePath))) {
        return false;
      }
    }
    return tryRemoveEmptyDir(lockDir);
  } finally {
    await unlink(reapPath).catch(() => {});
  }
}

async function withDirectoryLock<T>(dir: string, options: LockOptions, fn: (lease: LockLease) => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true });
  const lockDir = path.join(dir, POSTER_LOCK_DIR);
  const reapPath = path.join(dir, POSTER_LOCK_REAP_FILE);
  const owner = `${process.pid}-${randomUUID()}`;
  const ownerLeaseName = ownerFileName(owner);
  const ownerLeasePath = path.join(lockDir, ownerLeaseName);
  const safetyMarginMs = Math.min(1_000, Math.max(5, Math.floor(options.lockStaleMs / 4)));
  const deadline = Date.now() + options.lockTimeoutMs;

  for (;;) {
    let lockOccupied = false;
    let acquireError: unknown = null;

    try {
      await lstat(lockDir);
      lockOccupied = true;
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw statError;
      }
    }

    let initialExpiresAt = 0;
    if (!lockOccupied) {
      const stageDir = path.join(dir, `.poster-lock-stage-${owner}-${randomBytes(4).toString("hex")}`);
      initialExpiresAt = Date.now() + options.lockStaleMs;
      try {
        await mkdir(stageDir, { mode: 0o700 });
        await writeFile(
          path.join(stageDir, ownerLeaseName),
          JSON.stringify({ owner, expiresAt: initialExpiresAt }),
          { flag: "wx", mode: 0o600 },
        );
        await rename(stageDir, lockDir);
      } catch (error) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
        const code = (error as NodeJS.ErrnoException)?.code ?? "";
        if (!RENAME_BUSY_CODES.has(code)) throw error;
        lockOccupied = true;
        acquireError = error;
      }
    }

    if (lockOccupied) {
      const state = await readDirectoryLockState(lockDir);
      if (state.kind !== "missing" && await isDirectoryLockReapable(state, lockDir, options.lockStaleMs)) {
        if (await tryReapExpiredLock(lockDir, reapPath, options.lockStaleMs)) {
          if (Date.now() >= deadline) {
            throw new Error("Poster storage lock timeout", { cause: acquireError ?? undefined });
          }
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error("Poster storage lock timeout", { cause: acquireError ?? undefined });
      }
      await delay(5 + Math.floor(Math.random() * 15));
      continue;
    }

    let confirmedExpiresAt = initialExpiresAt;
    const leaseState: {
      released: boolean;
      lockLost: boolean;
      checking: boolean;
      activeRenew: Promise<void> | null;
    } = {
      released: false,
      lockLost: false,
      checking: false,
      activeRenew: null,
    };

    const renewLock = async () => {
      if (leaseState.released || leaseState.lockLost || leaseState.checking) return;
      let handle: Awaited<ReturnType<typeof open>> | null = null;
      try {
        handle = await open(ownerLeasePath, "r+");
        if (leaseState.released || leaseState.lockLost) return;
        const nextExpiresAt = Date.now() + options.lockStaleMs;
        const buf = Buffer.from(JSON.stringify({ owner, expiresAt: nextExpiresAt }), "utf8");
        await handle.truncate(0);
        await handle.write(buf, 0, buf.length, 0);
        confirmedExpiresAt = Math.max(confirmedExpiresAt, nextExpiresAt);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          leaseState.lockLost = true;
        }
      } finally {
        await handle?.close().catch(() => {});
      }
    };

    const renewTimer = setInterval(() => {
      if (leaseState.released || leaseState.lockLost || leaseState.checking || leaseState.activeRenew) return;
      leaseState.activeRenew = renewLock().finally(() => {
        leaseState.activeRenew = null;
      });
    }, options.lockRenewIntervalMs);
    renewTimer.unref?.();

    const lease: LockLease = {
      assertValid: async () => {
        if (leaseState.released || leaseState.lockLost) {
          throw new Error("Poster storage lock lost");
        }
        leaseState.checking = true;
        try {
          if (leaseState.activeRenew) {
            await leaseState.activeRenew.catch(() => {});
          }
          if (leaseState.released || leaseState.lockLost) {
            throw new Error("Poster storage lock lost");
          }
          if (Date.now() >= confirmedExpiresAt - safetyMarginMs) {
            leaseState.lockLost = true;
            throw new Error("Poster storage lock expired");
          }
          const diskInfo = await readLockInfo(ownerLeasePath);
          if (
            diskInfo.missing
            || diskInfo.info?.owner !== owner
            || Date.now() >= diskInfo.info.expiresAt - safetyMarginMs
          ) {
            leaseState.lockLost = true;
            throw new Error("Poster storage lock lost");
          }
          const dirState = await readDirectoryLockState(lockDir);
          if (
            dirState.kind !== "dir"
            || dirState.entries.length !== 1
            || dirState.entries[0]!.kind !== "valid"
            || dirState.entries[0]!.info.owner !== owner
          ) {
            leaseState.lockLost = true;
            throw new Error("Poster storage lock taken over");
          }
          confirmedExpiresAt = diskInfo.info.expiresAt;
        } finally {
          leaseState.checking = false;
        }
      },
    };

    try {
      return await fn(lease);
    } finally {
      leaseState.released = true;
      clearInterval(renewTimer);
      if (leaseState.activeRenew) await leaseState.activeRenew.catch(() => {});
      await unlink(ownerLeasePath).catch(() => {});
      await rmdir(lockDir).catch(() => {});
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
    return withDirectoryLock(dir, { lockStaleMs, lockTimeoutMs, lockRenewIntervalMs }, async (lease) => {
      await lease.assertValid();
      const isDirty = await hasDirtyCountFlag(dir);
      let currentCount = isDirty ? null : await readStoredCount(dir);
      if (currentCount === null) {
        currentCount = await countDir(dir);
        await lease.assertValid();
        await writeStoredCount(dir, currentCount);
        await clearDirtyCountFlag(dir);
      }
      if (currentCount >= maxCount) {
        throw new SchedulePosterClientError("本地作业库已满，请使用文件分享。", 400);
      }
      await lease.assertValid();
      await markDirtyCountFlag(dir);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const code = randomBytes(6).toString("hex");
        const snapshotPath = path.join(dir, `${code}.json`);
        try {
          await lease.assertValid();
          await writeFile(snapshotPath, content, { flag: "wx", mode: 0o600 });
          try {
            await lease.assertValid();
            await writeStoredCount(dir, currentCount + 1);
            await lease.assertValid();
          } catch (commitError) {
            await unlink(snapshotPath).catch(() => {});
            throw commitError;
          }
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
