import { writeFile } from "node:fs/promises";
import path from "node:path";
import { APK_LIMIT, apkName, isVersion, UI, UI_LIMIT } from "./release.ts";

const releases = "https://github.com/LanceKrager233/RIIC-Mobile/releases/";
const tagged = releases + "download/v";
const options = {
  redirect: "manual",
  headers: { "Accept-Encoding": "identity", "Cache-Control": "no-cache", "User-Agent": "RIIC-Web-Mobile/1" },
} as const;

// No API token. A redirect from the fixed release is the only permitted source
// of a temporary asset URL. Never follow a URL supplied by a phone or a bundle.
export function githubSource(request = globalThis.fetch) {
  async function redirect(url: string) {
    const response = await request(url, { ...options, signal: AbortSignal.timeout(20_000) });
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
      throw new Error("Missing release redirect");
    }
    return new URL(location, url).href;
  }

  async function latest() {
    const target = await redirect(releases + "latest/download/" + UI);
    const version = target.slice(tagged.length, -1 - UI.length);
    if (!isVersion(version) || target !== tagged + version + "/" + UI) throw new Error("Invalid release tag");
    return version;
  }

  async function asset(directory: string, version: string, name: string, limit: number) {
    const url = new URL(await redirect(tagged + version + "/" + name));
    if (url.origin !== "https://release-assets.githubusercontent.com" || url.username || url.password || url.hash
      || !/^\/github-production-release-asset\/1504652752\/[0-9a-f-]+$/i.test(url.pathname)) {
      throw new Error("Unexpected release asset host or repository");
    }
    const response = await request(url, { ...options, signal: AbortSignal.timeout(180_000) });
    const length = response.headers.get("content-length");
    if (response.status !== 200 || !response.body || (length !== null && !(Number(length) > 0 && Number(length) <= limit))) {
      await response.body?.cancel();
      throw new Error("Release asset unavailable or oversized");
    }
    const reader = response.body.getReader();
    async function* chunks() {
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw new Error("Asset size limit exceeded");
        yield value;
      }
      if (!size || (length !== null && size !== Number(length))) throw new Error("Incomplete asset");
    }
    try {
      await writeFile(path.join(directory, name), chunks(), { flag: "wx", mode: 0o600 });
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  async function download(directory: string, version: string) {
    if (!isVersion(version)) throw new Error("Invalid release version");
    await asset(directory, version, UI, UI_LIMIT);
    await asset(directory, version, apkName(version), APK_LIMIT);
  }

  return { latest, download };
}
