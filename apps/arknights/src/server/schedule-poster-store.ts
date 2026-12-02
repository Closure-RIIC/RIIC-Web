import { randomBytes } from "node:crypto";
import { mkdir, opendir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { posterDataOnly, readPosterFile, type SchedulePosterDocument } from "../schedule-poster-document.ts";

export const POSTER_MAX_COUNT = 300_000;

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

export function createPosterStore(options: PosterStoreOptions = {}) {
  const resolveDir = options.directory ?? directory;
  const maxCount = options.maxCount ?? POSTER_MAX_COUNT;
  const countDir = options.countDirectory ?? countPosterSnapshots;
  const directoryStates = new Map<string, Promise<{ count: number }>>();

  function getDirectoryState(dir: string): Promise<{ count: number }> {
    let statePromise = directoryStates.get(dir);
    if (!statePromise) {
      statePromise = (async () => {
        await mkdir(dir, { recursive: true });
        return { count: await countDir(dir) };
      })().catch((error) => {
        directoryStates.delete(dir);
        throw error;
      });
      directoryStates.set(dir, statePromise);
    }
    return statePromise;
  }

  async function savePosterSnapshot(doc: SchedulePosterDocument): Promise<string> {
    const content = JSON.stringify(posterDataOnly(doc));
    const dir = resolveDir();
    const state = await getDirectoryState(dir);
    if (state.count >= maxCount) throw new Error("本地作业库已满，请使用文件分享。");
    state.count += 1;
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const code = randomBytes(6).toString("hex");
        try {
          await writeFile(path.join(dir, `${code}.json`), content, { flag: "wx", mode: 0o600 });
          return code;
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "EEXIST" && attempt < 2) continue;
          throw error;
        }
      }
      throw new Error("生成作业码失败，请重试。");
    } catch (error) {
      state.count -= 1;
      throw error;
    }
  }

  async function loadPosterSnapshot(code: string): Promise<SchedulePosterDocument> {
    if (!/^[a-f0-9]{12}$/.test(code)) throw new Error("作业码应为 12 位字母数字。");
    return readPosterFile(await readFile(path.join(resolveDir(), `${code}.json`), "utf8"));
  }

  return { savePosterSnapshot, loadPosterSnapshot };
}

const defaultStore = createPosterStore();

export const savePosterSnapshot = defaultStore.savePosterSnapshot;
export const loadPosterSnapshot = defaultStore.loadPosterSnapshot;
