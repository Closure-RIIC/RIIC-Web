import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { githubSource } from "./github.ts";
import { createMirror } from "./mirror.ts";
import { APK_LIMIT, apkName, UI, verifyRelease } from "./release.ts";

const older = "1.5.1";
const newer = "1.5.2";
const root = await mkdtemp(path.join(tmpdir(), "riic-mirror-"));
const fixtures = process.env.RIIC_MOBILE_FIXTURES || path.join(root, "fixtures");
const fixture = (version: string, file: string) => path.join(fixtures, version, file);
const request = (name: string, method = "GET") => new Request("https://example.org/media/mobile/" + name, { method });
const storage = () => mkdtemp(path.join(root, "cache-"));

before(async () => {
  if (!process.env.RIIC_MOBILE_FIXTURES) {
    for (const version of [older, newer]) {
      await mkdir(path.join(fixtures, version), { recursive: true });
      await githubSource().download(path.join(fixtures, version), version);
    }
  }
});
after(() => rm(root, { recursive: true, force: true }));

async function copyPair(destination: string, version: string) {
  for (const name of [UI, apkName(version)]) await copyFile(fixture(version, name), path.join(destination, name));
}

async function expectFile(response: Response, version: string, name: string) {
  const bytes = await readFile(fixture(version, name));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), String(bytes.length));
  assert.equal(response.headers.get("location"), null);
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes));
}

test("cold_sync_and_coalescing", async () => {
  let downloads = 0;
  const mirror = createMirror(await storage(), {
    latest: async () => newer,
    download: async (dir, version) => { downloads++; await copyPair(dir, version); },
  });
  assert.equal((await mirror.download(request(UI))).status, 503);
  await Promise.all([mirror.sync(), mirror.sync(), mirror.sync()]);
  await mirror.sync();
  assert.equal(downloads, 1);
  const ui = await mirror.download(request(UI));
  assert.equal(ui.headers.get("cache-control"), "no-store");
  await expectFile(ui, newer, UI);
  const apk = await mirror.download(request(apkName(newer)));
  assert.equal(apk.headers.get("content-type"), "application/vnd.android.package-archive");
  await expectFile(apk, newer, apkName(newer));
  const head = await mirror.download(request(apkName(newer), "HEAD"));
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
});

test("upgrade_restart_and_rollback", async () => {
  const base = await storage();
  let version = older;
  const source = { latest: async () => version, download: copyPair };
  const mirror = createMirror(base, source);
  await mirror.sync();
  version = newer;
  await mirror.sync();
  await expectFile(await mirror.download(request(UI)), newer, UI);
  await expectFile(await mirror.download(request(apkName(older))), older, apkName(older));
  version = older;
  await assert.rejects(mirror.sync(), /rollback/);
  const offline = createMirror(base, { ...source, latest: async () => { throw new Error("offline"); } });
  await assert.rejects(offline.sync(), /offline/);
  await expectFile(await offline.download(request(UI)), newer, UI);
  await expectFile(await offline.download(request(apkName(newer))), newer, apkName(newer));
});

test("failed_updates_preserve_both_files", async () => {
  const base = await storage();
  let version = older;
  let fault = "";
  const mirror = createMirror(base, {
    latest: async () => version,
    download: async (dir, v) => {
      await copyPair(dir, v);
      if (fault === "missing") await rm(path.join(dir, apkName(v)));
      if (fault === "interrupted") throw new Error("connection lost");
      if (fault === "mixed") await copyFile(fixture(older, apkName(older)), path.join(dir, apkName(v)));
      if (fault === "race") version = older;
      if (fault === "invalid-ui") await writeFile(path.join(dir, UI), Buffer.alloc(512));
    },
  });
  await mirror.sync();
  const files = () => readdir(path.join(base, "mobile-updates"));
  const prior = await files();
  for (fault of ["missing", "interrupted", "mixed", "race", "invalid-ui"]) {
    version = newer;
    await assert.rejects(mirror.sync());
    assert.deepEqual(await files(), prior);
    await expectFile(await mirror.download(request(UI)), older, UI);
    await expectFile(await mirror.download(request(apkName(older))), older, apkName(older));
    assert.equal((await mirror.download(request(apkName(newer)))).status, 404);
  }
});

test("signature_and_version_binding", async () => {
  const apk = await readFile(fixture(newer, apkName(newer)));
  const ui = await readFile(fixture(newer, UI));
  assert.equal(verifyRelease(newer, apk, ui), 23);
  assert.throws(() => verifyRelease(older, apk, ui));
  const otherUi = await readFile(fixture(older, UI));
  assert.throws(() => verifyRelease(older, apk, otherUi));
  ui[99] ^= 1;
  assert.throws(() => verifyRelease(newer, apk, ui));
  ui[99] ^= 1;
  const directory = apk.readUInt32LE(apk.length - 6);
  const block = directory - 8 - Number(apk.readBigUInt64LE(directory - 24));
  for (const position of [10, 1048600, block + 64, block + 2100, directory + 9, apk.length - 1]) {
    apk[position] ^= 1;
    assert.throws(() => verifyRelease(newer, apk, ui));
    apk[position] ^= 1;
  }
});

test("cache_damage_and_repair", async () => {
  const base = await storage();
  const source = { latest: async () => newer, download: copyPair };
  const mirror = createMirror(base, source);
  await mirror.sync();
  const dir = path.join(base, "mobile-updates");
  const [committed] = await readdir(dir);
  await rm(path.join(dir, committed, apkName(newer)));
  assert.equal((await mirror.download(request(UI))).status, 503);
  await mirror.sync();
  await expectFile(await mirror.download(request(apkName(newer))), newer, apkName(newer));
  // A process killed before its final rename might leave a complete but
  // unpublished folder. A restart must not expose anything from that folder.
  const staging = path.join(dir, ".v1.5.1-interrupted");
  await mkdir(staging);
  await copyPair(staging, older);
  const restarted = createMirror(base, source);
  await restarted.sync();
  await expectFile(await restarted.download(request(UI)), newer, UI);
  assert.equal((await restarted.download(request(apkName(older)))).status, 404);
});

test("private_files_and_methods", async () => {
  const base = await storage();
  const mirror = createMirror(base);
  for (const name of ["", "v1.5.2.ui", ".incoming-a", "%2e%2e%2fsecret", "RIIC-Mobile-v01.2.3.apk", "nested/" + UI]) {
    assert.equal((await mirror.download(request(name))).status, 404);
  }
  assert.equal((await mirror.download(request(UI, "POST"))).status, 405);
  assert.deepEqual(await readdir(base), []);
  const missing = createMirror(undefined);
  await assert.rejects(missing.sync(), /storage/);
  assert.equal((await missing.download(request(UI))).status, 503);
});

test("confined_redirects_and_limits", async () => {
  const base = await storage();
  const github = "https://github.com/LanceKrager233/RIIC-Mobile/releases/download/v1.5.2/";
  const cdn = "https://release-assets.githubusercontent.com/github-production-release-asset/1504652752/abcd";
  const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
  assert.equal(await githubSource(async () => redirect(github + UI)).latest(), newer);
  for (const bad of [github + UI + "?redirect=1", github.replace("v1.5.2", "v1.5.2-beta") + UI]) {
    await assert.rejects(githubSource(async () => redirect(bad)).latest());
  }
  for (const bad of [cdn.replace("1504652752", "1"), cdn.replace("https:", "http:"), "https://example.org/"]) {
    let calls = 0;
    const client = githubSource(async () => { calls++; return redirect(bad); });
    await assert.rejects(client.download(base, newer));
    assert.equal(calls, 1);
  }
  for (const result of [
    redirect(cdn),
    new Response("small", { headers: { "content-length": String(APK_LIMIT + 1) } }),
    new Response(new Uint8Array(524289)),
    new Response("short", { headers: { "content-length": "50" } }),
  ]) {
    const client = githubSource(async url => String(url) === cdn ? result : redirect(cdn));
    await assert.rejects(client.download(await storage(), newer));
  }
});
