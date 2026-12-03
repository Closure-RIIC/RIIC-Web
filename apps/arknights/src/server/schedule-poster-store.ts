import { randomBytes } from "node:crypto";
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
const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 10_000;

export type PosterStoreOptions = {
  directory?: () => string;
  maxCount?: number;
  countDirectory?: (dir: string) => Promise<number>;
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

async function withDirectoryLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true });
  const lockPath = path.join(dir, POSTER_LOCK_FILE);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(String(process.pid), "utf8").catch(() => {});
      } finally {
        await handle.close().catch(() => {});
      }
      try {
        return await fn();
      } finally {
        await unlink(lockPath).catch(() => {});
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      }
      if (Date.now() >= deadline) throw new Error("Poster storage lock timeout", { cause: error });
      await delay(5 + Math.floor(Math.random() * 15));
    }
  }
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

  async function savePosterSnapshot(doc: SchedulePosterDocument): Promise<string> {
    const content = serializePosterDocument(doc);
    const dir = resolveDir();
    return withDirectoryLock(dir, async () => {
      let currentCount = await readStoredCount(dir);
      if (currentCount === null) {
        currentCount = await countDir(dir);
        await writeStoredCount(dir, currentCount);
      }
      if (currentCount >= maxCount) {
        throw new SchedulePosterClientError("本地作业库已满，请使用文件分享。", 400);
      }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const code = randomBytes(6).toString("hex");
        try {
          await writeFile(path.join(dir, `${code}.json`), content, { flag: "wx", mode: 0o600 });
          await writeStoredCount(dir, currentCount + 1);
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
