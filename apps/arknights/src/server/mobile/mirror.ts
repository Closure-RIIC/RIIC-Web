import { openAsBlob } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { isPrivateStorageChild, isSafePrivateStorageRoot } from "@riic/platform-server/private-storage";
import { githubSource } from "./github.ts";
import { APK_LIMIT, apkName, compareVersions, isVersion, UI, UI_LIMIT, verifyRelease } from "./release.ts";

const prefix = "/media/mobile/";
const apkType = "application/vnd.android.package-archive";
const uiType = "application/octet-stream";

async function storage(base: string | undefined) {
  if (!base || !path.isAbsolute(base)) throw new Error("Mobile storage unavailable");
  const root = await realpath(base);
  const cwd = process.cwd();
  if (!isSafePrivateStorageRoot(root, [cwd]) || isPrivateStorageChild(cwd, root)) {
    throw new Error("Unsafe mobile storage");
  }
  const dir = path.join(root, "mobile-updates");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await realpath(dir)) !== dir) throw new Error("Mobile storage must be a real directory");
  return dir;
}

// File-backed blobs stream downloads without keeping an APK per client in RAM.
// Node also refuses to read a modified file after openAsBlob.
async function file(name: string, max: number, type: string) {
  const info = await lstat(name);
  if (!info.isFile() || !info.size || info.size > max) throw new Error("Invalid cached file");
  const blob = await openAsBlob(name, { type });
  async function unchanged() {
    const now = await lstat(name).catch(() => null);
    return now?.isFile() && now.ino === info.ino && now.size === info.size && now.ctimeMs === info.ctimeMs;
  }
  return { blob, unchanged };
}

async function load(dir: string, version: string) {
  const ui = await file(path.join(dir, UI), UI_LIMIT, uiType);
  const apk = await file(path.join(dir, apkName(version)), APK_LIMIT, apkType);
  const code = verifyRelease(version, Buffer.from(await apk.blob.arrayBuffer()), Buffer.from(await ui.blob.arrayBuffer()));
  return { version, code, apk, ui };
}

type Release = Awaited<ReturnType<typeof load>>;

async function intact(release: Release) {
  return await release.ui.unchanged() && await release.apk.unchanged();
}

function failure(status: number) {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (status === 405) headers.set("Allow", "GET, HEAD");
  if (status === 503) headers.set("Retry-After", "60");
  return new Response(null, { status, headers });
}

export function createMirror(base: string | undefined, source = githubSource()) {
  // Only verified pairs enter the catalogue. Requests never perform a fetch,
  // build a filesystem path, or expose a staging directory.
  const releases = new Map<string, Release>();
  let current: Release | undefined;
  let pending: Promise<void> | undefined;
  let phase = "storage";

  async function restore(dir: string) {
    const folders = (await readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && entry.name.startsWith("v"))
      .map(entry => ({ name: entry.name, version: entry.name.slice(1).split("-")[0] }))
      .filter(entry => isVersion(entry.version))
      .sort((a, b) => compareVersions(b.version, a.version));
    for (const { name, version } of folders) {
      if (releases.has(version)) continue;
      try {
        const cached = await load(path.join(dir, name), version);
        current ??= cached;
        releases.set(version, cached);
      } catch {
        console.error("[mobile] Invalid cached release", version);
      }
    }
  }

  async function refresh() {
    phase = "storage";
    const dir = await storage(base);
    if (!current) await restore(dir);
    phase = "latest release";
    const version = await source.latest();
    if (!isVersion(version)) throw new Error("Invalid release tag");
    if (current) {
      if (compareVersions(version, current.version) < 0) throw new Error("Refusing version rollback");
      if (version === current.version && await intact(current)) return;
    }

    phase = "staging";
    const stage = await mkdtemp(path.join(dir, ".v" + version + "-"));
    try {
      phase = "asset download";
      await source.download(stage, version);
      phase = "signature and version checks";
      const candidate = await load(stage, version);
      if (current && (version === current.version ? candidate.code !== current.code : candidate.code <= current.code)) {
        throw new Error("Unexpected Android version code");
      }
      phase = "release recheck";
      if (await source.latest() !== version) throw new Error("Release changed during download");

      // A single same-filesystem rename commits both files. Keep the unique
      // suffix so a repair never overwrites a file still open for download.
      phase = "publication";
      const destination = path.join(dir, path.basename(stage).slice(1));
      await rename(stage, destination);
      const installed = await load(destination, version);
      releases.set(version, installed);
      current = installed;
      console.info("[mobile] Published", version);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  function sync() {
    pending ??= refresh().finally(() => { pending = undefined; });
    return pending;
  }

  async function download(request: Request) {
    const pathname = new URL(request.url).pathname;
    if (!pathname.startsWith(prefix)) return failure(404);
    if (request.method !== "GET" && request.method !== "HEAD") return failure(405);
    const name = pathname.slice(prefix.length);
    const version = name.match(/^RIIC-Mobile-v(.+)\.apk$/)?.[1];
    if (name !== UI && (!version || !isVersion(version))) return failure(404);
    const release = version ? releases.get(version) : current;
    if (!release) return failure(current ? 404 : 503);
    if (!await intact(release)) return failure(503);
    const { blob } = version ? release.apk : release.ui;
    return new Response(request.method === "HEAD" ? null : blob, {
      headers: {
        "Content-Type": blob.type,
        "Content-Length": String(blob.size),
        "Content-Disposition": 'attachment; filename="' + name + '"',
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": version ? "public, max-age=86400, immutable" : "no-store",
      },
    });
  }

  return { sync, download, phase: () => phase, available: () => current?.version };
}

export const mobileMirror = createMirror(process.env.BETA_STORAGE_DIR);
