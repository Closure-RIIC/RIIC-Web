import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createManualScheduleDraft } from "../manual-schedule.ts";
import { createPosterDocument, POSTER_MAX_BYTES } from "../schedule-poster-document.ts";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import { createSchedulePoster, createSchedulePosterHandlers, getSchedulePoster } from "./schedule-poster-api.ts";
import { countPosterSnapshots, createPosterStore, POSTER_MAX_COUNT } from "./schedule-poster-store.ts";

const layoutJson = JSON.parse(readFileSync(new URL("../../../../packages/arknights-domain/src/layouts/252.json", import.meta.url), "utf8")) as BaseBlueprint;

function sampleDocument() {
  const draft = createManualScheduleDraft([12, 12]);
  draft.shifts[0]!.rooms.trade_1 = { operators: ["阿米娅", "巫恋", null] };
  return createPosterDocument(layoutJson, draft, [
    { id: "char_002_amiya", name: "阿米娅", elite: 2, level: 73, own: true, potential: 4, rarity: 5 },
    { id: "char_254_vodfox", name: "巫恋", elite: 1, level: 42, own: true, potential: 2, rarity: 5 },
  ]);
}

test("Nitro poster API validates and persists a share document outside the release tree", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-api-"));
  const previous = process.env.SCHEDULE_POSTER_STORAGE_DIR;
  process.env.SCHEDULE_POSTER_STORAGE_DIR = storage;
  const document = sampleDocument();
  try {
    const rejected = await createSchedulePoster(new Request("http://localhost/api/schedule-posters", {
      method: "POST",
      headers: { Origin: "https://elsewhere.example" },
      body: JSON.stringify(document),
    }));
    assert.equal(rejected.status, 403);

    const created = await createSchedulePoster(new Request("http://localhost/api/schedule-posters", {
      method: "POST",
      headers: { Origin: "http://localhost" },
      body: JSON.stringify(document),
    }));
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("Cache-Control"), "no-store");
    const { code } = await created.json() as { code: string };
    assert.match(code, /^[a-f0-9]{12}$/);

    const loaded = await getSchedulePoster(new Request(`http://localhost/api/schedule-posters?code=${code}`));
    assert.equal(loaded.status, 200);
    assert.equal(loaded.headers.get("Cache-Control"), "no-store");
    assert.deepEqual((await loaded.json()).document, document);
  } finally {
    if (previous === undefined) delete process.env.SCHEDULE_POSTER_STORAGE_DIR;
    else process.env.SCHEDULE_POSTER_STORAGE_DIR = previous;
    await rm(storage, { recursive: true, force: true });
  }
});

test("poster store allows the 300,000th snapshot at 299,999, rejects at 300,000, and keeps legacy codes readable", async () => {
  assert.equal(POSTER_MAX_COUNT, 300_000);
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-limit-"));
  const document = sampleDocument();
  const legacyCode = "abcdef012345";
  await writeFile(path.join(storage, `${legacyCode}.json`), JSON.stringify(document), "utf8");
  let initialScanCalls = 0;
  const store = createPosterStore({
    directory: () => storage,
    countDirectory: async () => {
      initialScanCalls += 1;
      return POSTER_MAX_COUNT - 1;
    },
  });
  const handlers = createSchedulePosterHandlers(store);
  try {
    const accepted = await handlers.createSchedulePoster(new Request("http://localhost/api/schedule-posters", {
      method: "POST",
      headers: { Origin: "http://localhost" },
      body: JSON.stringify(document),
    }));
    assert.equal(accepted.status, 201);
    const { code: newCode } = await accepted.json() as { code: string };
    assert.match(newCode, /^[a-f0-9]{12}$/);

    const rejected = await handlers.createSchedulePoster(new Request("http://localhost/api/schedule-posters", {
      method: "POST",
      headers: { Origin: "http://localhost" },
      body: JSON.stringify(document),
    }));
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json() as { error: string }).error, "本地作业库已满，请使用文件分享。");
    assert.equal(initialScanCalls, 1);

    const legacyLoaded = await handlers.getSchedulePoster(new Request(`http://localhost/api/schedule-posters?code=${legacyCode}`));
    assert.equal(legacyLoaded.status, 200);
    assert.deepEqual((await legacyLoaded.json()).document, document);

    const newLoaded = await handlers.getSchedulePoster(new Request(`http://localhost/api/schedule-posters?code=${newCode}`));
    assert.equal(newLoaded.status, 200);
    assert.deepEqual((await newLoaded.json()).document, document);
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
});

test("poster store scans .json snapshots only on cold start and API enforces 256 KiB payload limit", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-scan-"));
  const document = sampleDocument();
  await writeFile(path.join(storage, "000000000001.json"), JSON.stringify(document), "utf8");
  await writeFile(path.join(storage, "000000000002.json"), JSON.stringify(document), "utf8");
  await writeFile(path.join(storage, "notes.txt"), "ignored", "utf8");

  let scanCalls = 0;
  const store = createPosterStore({
    directory: () => storage,
    maxCount: 3,
    countDirectory: async (dir) => {
      scanCalls += 1;
      return countPosterSnapshots(dir);
    },
  });
  const handlers = createSchedulePosterHandlers(store);
  try {
    const oversized = "x".repeat(POSTER_MAX_BYTES + 1);
    const tooLarge = await handlers.createSchedulePoster(new Request("http://localhost/api/schedule-posters", {
      method: "POST",
      headers: { Origin: "http://localhost" },
      body: oversized,
    }));
    assert.equal(tooLarge.status, 413);

    const third = await handlers.createSchedulePoster(new Request("http://localhost/api/schedule-posters", {
      method: "POST",
      headers: { Origin: "http://localhost" },
      body: JSON.stringify(document),
    }));
    assert.equal(third.status, 201);

    const fourth = await handlers.createSchedulePoster(new Request("http://localhost/api/schedule-posters", {
      method: "POST",
      headers: { Origin: "http://localhost" },
      body: JSON.stringify(document),
    }));
    assert.equal(fourth.status, 400);
    assert.equal(scanCalls, 1);
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
});

test("poster store enforces capacity across independent store instances sharing a directory", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-multi-"));
  const document = sampleDocument();
  await writeFile(path.join(storage, "000000000001.json"), JSON.stringify(document), "utf8");
  await writeFile(path.join(storage, "000000000002.json"), JSON.stringify(document), "utf8");

  const storeA = createPosterStore({ directory: () => storage, maxCount: 3 });
  const storeB = createPosterStore({ directory: () => storage, maxCount: 3 });
  try {
    const outcomes = await Promise.allSettled([
      storeA.savePosterSnapshot(document),
      storeB.savePosterSnapshot(document),
    ]);
    const fulfilled = outcomes.filter((item) => item.status === "fulfilled");
    const rejected = outcomes.filter((item) => item.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.match((rejected[0] as PromiseRejectedResult).reason.message, /本地作业库已满/);
    assert.equal(await countPosterSnapshots(storage), 3);

    const storeC = createPosterStore({ directory: () => storage, maxCount: 3 });
    await assert.rejects(() => storeC.savePosterSnapshot(document), /本地作业库已满/);
    assert.equal(await countPosterSnapshots(storage), 3);
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
});

test("poster API enforces 256 KiB after schema normalization and redacts filesystem errors", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-boundary-"));
  const store = createPosterStore({ directory: () => storage });
  const handlers = createSchedulePosterHandlers(store);
  try {
    const base = sampleDocument();
    // Omit defaulted presentation fields so normalized JSON grows beyond raw bytes.
    const rawDraftText = JSON.stringify({
      ...base,
      presentation: { hiddenFacilities: [], backgroundColor: "#eff0ec" },
      meta: { ...base.meta, notes: "" },
      operators: Array.from({ length: 1000 }, (_, idx) => ({
        id: `char_${String(idx).padStart(4, "0")}_${"x".repeat(70)}`,
        name: `op_${String(idx).padStart(4, "0")}_${"y".repeat(70)}`,
        elite: 2,
        level: 90,
        own: true,
        potential: 6,
        rarity: 6,
        mainSkillLevel: 7,
        skills: [
          { index: 1, specializeLevel: 3 },
          { index: 2, specializeLevel: 3 },
          { index: 3, specializeLevel: 3 },
        ],
      })),
    });
    const trimmedDoc = JSON.parse(rawDraftText) as {
      operators: Array<{ id: string; name: string; elite: number; level: number; own: boolean; potential: number; rarity: number }>;
      meta: { instructions: string; notes: string };
    };
    while (Buffer.byteLength(JSON.stringify(trimmedDoc), "utf8") > POSTER_MAX_BYTES - 40) {
      trimmedDoc.operators.pop();
    }
    const fillerNeeded = POSTER_MAX_BYTES - Buffer.byteLength(JSON.stringify(trimmedDoc), "utf8");
    assert.ok(fillerNeeded >= 40 && fillerNeeded <= 450);
    // Pad instructions (<=240), notes (<=120), and layout.scenario.base_workforce if needed so raw bytes == POSTER_MAX_BYTES.
    const instructionsPad = Math.min(240, fillerNeeded);
    trimmedDoc.meta.instructions = "a".repeat(instructionsPad);
    const notesPad = Math.min(120, fillerNeeded - instructionsPad);
    trimmedDoc.meta.notes = "b".repeat(notesPad);
    const remaining = fillerNeeded - instructionsPad - notesPad;
    if (remaining > 0) {
      const mutable = trimmedDoc as typeof trimmedDoc & { draft: { externalOperatorNames: string[] } };
      mutable.draft.externalOperatorNames = ["x".repeat(remaining - 2)];
    }
    const boundaryRaw = JSON.stringify(trimmedDoc);
    assert.equal(Buffer.byteLength(boundaryRaw, "utf8"), POSTER_MAX_BYTES);

    const rejectedNormalized = await handlers.createSchedulePoster(new Request("http://localhost/api/schedule-posters", {
      method: "POST",
      headers: { Origin: "http://localhost" },
      body: boundaryRaw,
    }));
    assert.equal(rejectedNormalized.status, 413);

    // Point store to a regular file path so mkdir fails with EEXIST/ENOTDIR containing the server path.
    const brokenPath = path.join(storage, "not-a-directory");
    await writeFile(brokenPath, "blocking-file", "utf8");
    const brokenHandlers = createSchedulePosterHandlers(createPosterStore({ directory: () => brokenPath }));
    const failedResponse = await brokenHandlers.createSchedulePoster(new Request("http://localhost/api/schedule-posters", {
      method: "POST",
      headers: { Origin: "http://localhost" },
      body: JSON.stringify(base),
    }));
    assert.equal(failedResponse.status, 500);
    const failedBody = await failedResponse.json() as { error: string };
    assert.equal(failedBody.error, "保存失败，请稍后重试。");
    assert.equal(failedBody.error.includes(storage), false);
    assert.equal(failedBody.error.includes("not-a-directory"), false);
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
});

test("poster lock renews across slow operations past lockStaleMs and enforces owner-checked release and expiresAt takeover", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-lock-"));
  const document = sampleDocument();
  await writeFile(path.join(storage, "000000000001.json"), JSON.stringify(document), "utf8");
  await writeFile(path.join(storage, "000000000002.json"), JSON.stringify(document), "utf8");

  try {
    let enterSlowScan!: () => void;
    const slowScanStarted = new Promise<void>((resolve) => {
      enterSlowScan = resolve;
    });
    const storeSlow = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      lockStaleMs: 120,
      lockRenewIntervalMs: 30,
      lockTimeoutMs: 1_500,
      countDirectory: async (dir) => {
        enterSlowScan();
        await delay(320);
        return countPosterSnapshots(dir);
      },
    });
    const storeFast = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      lockStaleMs: 120,
      lockRenewIntervalMs: 30,
      lockTimeoutMs: 1_500,
    });

    const slowPromise = storeSlow.savePosterSnapshot(document);
    await slowScanStarted;
    const fastPromise = storeFast.savePosterSnapshot(document);

    const [slowResult, fastResult] = await Promise.allSettled([slowPromise, fastPromise]);
    assert.equal(slowResult.status, "fulfilled");
    assert.equal(fastResult.status, "rejected");
    assert.match((fastResult as PromiseRejectedResult).reason.message, /本地作业库已满/);
    assert.equal(await countPosterSnapshots(storage), 3);

    // An active lock with a future expiresAt must NOT be stolen even if directory/file mtime is old.
    const lockDir = path.join(storage, ".poster-write.lock");
    await mkdir(lockDir, { recursive: true });
    const activeLeasePath = path.join(lockDir, "owner-active-other.json");
    await writeFile(activeLeasePath, JSON.stringify({ owner: "active-other", expiresAt: Date.now() + 60_000 }), "utf8");
    const past = new Date(Date.now() - 3_600_000);
    await utimes(activeLeasePath, past, past);
    await utimes(lockDir, past, past);
    const storeBlocked = createPosterStore({
      directory: () => storage,
      maxCount: 4,
      lockStaleMs: 120,
      lockRenewIntervalMs: 30,
      lockTimeoutMs: 150,
    });
    await assert.rejects(() => storeBlocked.savePosterSnapshot(document), /Poster storage lock timeout/);
    assert.equal(JSON.parse(await readFile(activeLeasePath, "utf8")).owner, "active-other");

    // An expired expiresAt lock IS reaped even if mtime is brand new.
    await rm(activeLeasePath, { force: true });
    await writeFile(
      path.join(lockDir, "owner-crashed-other.json"),
      JSON.stringify({ owner: "crashed-other", expiresAt: Date.now() - 50 }),
      "utf8",
    );
    const storeTakeover = createPosterStore({
      directory: () => storage,
      maxCount: 4,
      lockStaleMs: 120,
      lockRenewIntervalMs: 30,
      lockTimeoutMs: 500,
    });
    const takeoverCode = await storeTakeover.savePosterSnapshot(document);
    assert.match(takeoverCode, /^[a-f0-9]{12}$/);
    assert.equal(await countPosterSnapshots(storage), 4);

    // When taken over externally, stale writer must abort save without overwriting count/snapshots or deleting/overwriting new lock.
    let inLock!: () => void;
    let releaseLock!: () => void;
    const entered = new Promise<void>((resolve) => {
      inLock = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await rm(path.join(storage, ".poster-count"), { force: true });
    const storeOwnerCheck = createPosterStore({
      directory: () => storage,
      maxCount: 5,
      lockStaleMs: 500,
      lockRenewIntervalMs: 25,
      lockTimeoutMs: 1_000,
      countDirectory: async (dir) => {
        inLock();
        await gate;
        return countPosterSnapshots(dir);
      },
    });
    const ownerCheckPromise = storeOwnerCheck.savePosterSnapshot(document);
    await entered;
    const lockFiles = await readdir(lockDir);
    assert.equal(lockFiles.length, 1);
    const initialLeaseFile = lockFiles[0]!;
    const initialLock = JSON.parse(await readFile(path.join(lockDir, initialLeaseFile), "utf8")) as { owner: string };
    assert.equal(initialLeaseFile, `owner-${initialLock.owner}.json`);

    await rm(path.join(lockDir, initialLeaseFile), { force: true });
    const externalLeasePath = path.join(lockDir, "owner-external-new-owner.json");
    const externalExpiresAt = Date.now() + 60_000;
    await writeFile(externalLeasePath, JSON.stringify({ owner: "external-new-owner", expiresAt: externalExpiresAt }), "utf8");
    // Allow renewTimer to tick at least once and observe ENOENT -> lockLost without touching external owner's lease.
    await delay(75);
    releaseLock();
    await assert.rejects(() => ownerCheckPromise, /Poster storage lock/);
    assert.equal(await countPosterSnapshots(storage), 4);
    await assert.rejects(() => stat(path.join(storage, ".poster-count")), { code: "ENOENT" });
    assert.deepEqual(
      JSON.parse(await readFile(externalLeasePath, "utf8")),
      { owner: "external-new-owner", expiresAt: externalExpiresAt },
    );
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
});

test("poster store rejects stale writer taken over while racing for the final slot", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-takeover-race-"));
  const document = sampleDocument();
  await writeFile(path.join(storage, "000000000001.json"), JSON.stringify(document), "utf8");
  await writeFile(path.join(storage, "000000000002.json"), JSON.stringify(document), "utf8");

  try {
    let enterStaleScan!: () => void;
    let releaseStaleScan!: () => void;
    const staleEntered = new Promise<void>((resolve) => {
      enterStaleScan = resolve;
    });
    const staleGate = new Promise<void>((resolve) => {
      releaseStaleScan = resolve;
    });

    const storeStale = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      lockStaleMs: 80,
      lockRenewIntervalMs: 10_000,
      lockTimeoutMs: 500,
      countDirectory: async (dir) => {
        enterStaleScan();
        await staleGate;
        return countPosterSnapshots(dir);
      },
    });
    const storeWinner = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      lockStaleMs: 80,
      lockRenewIntervalMs: 25,
      lockTimeoutMs: 1_000,
    });

    const stalePromise = storeStale.savePosterSnapshot(document);
    await staleEntered;
    await delay(120);
    const winnerCode = await storeWinner.savePosterSnapshot(document);
    assert.match(winnerCode, /^[a-f0-9]{12}$/);

    releaseStaleScan();
    await assert.rejects(() => stalePromise, /Poster storage lock/);
    assert.equal(await countPosterSnapshots(storage), 3);
    assert.equal(JSON.parse(await readFile(path.join(storage, ".poster-count"), "utf8")).count, 3);
    await assert.rejects(() => stat(path.join(storage, ".poster-count.dirty")), { code: "ENOENT" });
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
});

test("poster store respects backoff and times out when an expired lock cannot be removed", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-unremovable-lock-"));
  const document = sampleDocument();
  try {
    const lockDir = path.join(storage, ".poster-write.lock");
    const blockerDir = path.join(lockDir, "unremovable-blocker");
    await mkdir(blockerDir, { recursive: true });
    await writeFile(path.join(blockerDir, "keep.txt"), "locked", "utf8");
    const staleLeasePath = path.join(lockDir, "owner-stale.json");
    await writeFile(staleLeasePath, JSON.stringify({ owner: "stale", expiresAt: Date.now() - 1_000 }), "utf8");
    const past = new Date(Date.now() - 60_000);
    await utimes(staleLeasePath, past, past);
    await utimes(lockDir, past, past);

    const store = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      lockStaleMs: 60,
      lockRenewIntervalMs: 20,
      lockTimeoutMs: 180,
    });
    const startedAt = Date.now();
    await assert.rejects(() => store.savePosterSnapshot(document), /Poster storage lock timeout/);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 140, `Expected timeout backoff >= 140ms, got ${elapsed}ms`);
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
});

test("poster store recovers exact count when .poster-count.dirty marks a crash before count update", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-dirty-"));
  const document = sampleDocument();
  try {
    const store = createPosterStore({ directory: () => storage, maxCount: 3 });
    const first = await store.savePosterSnapshot(document);
    assert.match(first, /^[a-f0-9]{12}$/);
    // Normal save cleans up the dirty flag after updating .poster-count.
    await assert.rejects(() => stat(path.join(storage, ".poster-count.dirty")), { code: "ENOENT" });
    assert.equal(JSON.parse(await readFile(path.join(storage, ".poster-count"), "utf8")).count, 1);

    // Simulate a snapshot written after marking dirty while crashing before updating .poster-count:
    // 3 snapshot files exist on disk, .poster-count is stale at 2, and .poster-count.dirty is present.
    await writeFile(path.join(storage, "000000000002.json"), JSON.stringify(document), "utf8");
    await writeFile(path.join(storage, "000000000003.json"), JSON.stringify(document), "utf8");
    await writeFile(path.join(storage, ".poster-count"), JSON.stringify({ count: 2 }), "utf8");
    await writeFile(path.join(storage, ".poster-count.dirty"), JSON.stringify({ pid: 99999 }), "utf8");

    const recoveredStore = createPosterStore({ directory: () => storage, maxCount: 3 });
    await assert.rejects(() => recoveredStore.savePosterSnapshot(document), /本地作业库已满/);
    assert.equal(await countPosterSnapshots(storage), 3);
    assert.equal(JSON.parse(await readFile(path.join(storage, ".poster-count"), "utf8")).count, 3);
    await assert.rejects(() => stat(path.join(storage, ".poster-count.dirty")), { code: "ENOENT" });
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
});

test("poster store rejects at loop entry when backoff crosses deadline even if the lock frees during delay", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-deadline-"));
  const document = sampleDocument();
  const origNow = Date.now;
  const origRandom = Math.random;
  try {
    const lockDir = path.join(storage, ".poster-write.lock");
    await mkdir(lockDir, { recursive: true });
    await writeFile(
      path.join(lockDir, "owner-active.json"),
      JSON.stringify({ owner: "active", expiresAt: 1_060_000 }),
      "utf8",
    );

    let nowCalls = 0;
    let fakeNow = 1_000_000;
    let lockReleasedDuringDelay = false;
    Math.random = () => 0.99;
    Date.now = () => {
      nowCalls += 1;
      if (nowCalls === 1) return 1_000_000; // deadline = 1_000_050
      if (nowCalls === 2) return 1_000_010; // attempt 0 loop entry (< deadline)
      if (nowCalls === 3) return 1_000_010; // isDirectoryLockReapable
      if (nowCalls === 4) {
        // Passes pre-delay deadline check (< 1_000_050), then releases lock and crosses deadline during delay(19).
        setImmediate(() => {
          rmSync(lockDir, { recursive: true, force: true });
          fakeNow = 1_000_050;
          lockReleasedDuringDelay = true;
        });
        return 1_000_049;
      }
      return fakeNow;
    };

    let scanCalls = 0;
    const store = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      lockStaleMs: 5_000,
      lockTimeoutMs: 50,
      countDirectory: async (dir) => {
        scanCalls += 1;
        return countPosterSnapshots(dir);
      },
    });

    await assert.rejects(() => store.savePosterSnapshot(document), /Poster storage lock timeout/);
    assert.equal(lockReleasedDuringDelay, true);
    assert.equal(nowCalls, 6);
    assert.equal(scanCalls, 0);
    assert.equal(await countPosterSnapshots(storage), 0);
    await assert.rejects(() => stat(lockDir), { code: "ENOENT" });
  } finally {
    Date.now = origNow;
    Math.random = origRandom;
    await rm(storage, { recursive: true, force: true });
  }
});

test("poster lock enforces renew/reap dead zone and expiresAt-only .reap guard", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-deadzone-"));
  const document = sampleDocument();
  try {
    const lockDir = path.join(storage, ".poster-write.lock");
    await mkdir(lockDir, { recursive: true });

    // 1) Under default 15s lockStaleMs (reapGraceMs=2500ms), an owner expired only 1000ms ago is inside the dead zone and NOT reaped.
    const withinGracePath = path.join(lockDir, "owner-within-grace.json");
    await writeFile(
      withinGracePath,
      JSON.stringify({ owner: "within-grace", expiresAt: Date.now() - 1_000 }),
      "utf8",
    );
    const defaultDeadZoneStore = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      lockTimeoutMs: 60,
    });
    await assert.rejects(() => defaultDeadZoneStore.savePosterSnapshot(document), /Poster storage lock timeout/);
    assert.equal(JSON.parse(await readFile(withinGracePath, "utf8")).owner, "within-grace");

    // 2) Active .reap guard with future expiresAt and old mtime must NOT be removed even if owner lock is past grace.
    await rm(withinGracePath, { force: true });
    await writeFile(
      path.join(lockDir, "owner-stale.json"),
      JSON.stringify({ owner: "stale", expiresAt: Date.now() - 60_000 }),
      "utf8",
    );
    const reapDir = path.join(storage, ".poster-write.lock.reap");
    await mkdir(reapDir, { recursive: true });
    const activeReapLeasePath = path.join(reapDir, "reaper-active-reaper.json");
    const activeReapExpiresAt = Date.now() + 60_000;
    await writeFile(
      activeReapLeasePath,
      JSON.stringify({ reaperId: "active-reaper", expiresAt: activeReapExpiresAt }),
      "utf8",
    );
    const past = new Date(Date.now() - 3_600_000);
    await utimes(activeReapLeasePath, past, past);
    await utimes(reapDir, past, past);
    const blockedByReapStore = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      lockStaleMs: 120,
      lockTimeoutMs: 80,
    });
    await assert.rejects(() => blockedByReapStore.savePosterSnapshot(document), /Poster storage lock timeout/);
    assert.deepEqual(
      JSON.parse(await readFile(activeReapLeasePath, "utf8")),
      { reaperId: "active-reaper", expiresAt: activeReapExpiresAt },
    );

    // 3) Expired .reap guard (past expiresAt even with fresh mtime) IS cleaned up and reaping succeeds.
    await rm(activeReapLeasePath, { force: true });
    await writeFile(
      path.join(reapDir, "reaper-crashed-reaper.json"),
      JSON.stringify({ reaperId: "crashed-reaper", expiresAt: Date.now() - 50 }),
      "utf8",
    );
    const takeOverStore = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      lockStaleMs: 120,
      lockTimeoutMs: 500,
    });
    const code = await takeOverStore.savePosterSnapshot(document);
    assert.match(code, /^[a-f0-9]{12}$/);
    await assert.rejects(() => stat(reapDir), { code: "ENOENT" });

    // 4) renew refuses once inside safetyMarginMs and marks lockLost without extending lease.
    const renewGuardStore = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      lockStaleMs: 120,
      safetyMarginMs: 80,
      lockRenewIntervalMs: 45,
      lockTimeoutMs: 500,
      countDirectory: async (dir) => {
        await delay(75);
        return countPosterSnapshots(dir);
      },
    });
    await rm(path.join(storage, ".poster-count"), { force: true });
    await assert.rejects(() => renewGuardStore.savePosterSnapshot(document), /Poster storage lock/);
    assert.equal(await countPosterSnapshots(storage), 1);
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
});

test("poster store protects count monotonicity, preserves dirty flag, and never unlinks after count commit", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-monotonic-"));
  const document = sampleDocument();
  const origNow = Date.now;
  try {
    // 1) Monotonic guard prevents stale rescan count from overwriting a newer stored count or clearing dirty flag.
    await writeFile(path.join(storage, "000000000001.json"), JSON.stringify(document), "utf8");
    await writeFile(path.join(storage, "000000000002.json"), JSON.stringify(document), "utf8");
    await writeFile(path.join(storage, ".poster-count"), JSON.stringify({ count: 3 }), "utf8");
    await writeFile(path.join(storage, ".poster-count.dirty"), JSON.stringify({ pid: 99999 }), "utf8");

    const staleCountStore = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      countDirectory: async () => 2,
    });
    await assert.rejects(() => staleCountStore.savePosterSnapshot(document), /Poster storage count superseded/);
    assert.equal(JSON.parse(await readFile(path.join(storage, ".poster-count"), "utf8")).count, 3);
    await stat(path.join(storage, ".poster-count.dirty"));

    // 2) Once writeStoredCount commits count=2, losing the lease before clearDirtyCountFlag must NOT unlink the snapshot.
    await rm(path.join(storage, ".poster-count.dirty"), { force: true });
    await rm(path.join(storage, "000000000002.json"), { force: true });
    await writeFile(path.join(storage, ".poster-count"), JSON.stringify({ count: 1 }), "utf8");
    const countPath = path.join(storage, ".poster-count");
    Date.now = () => {
      try {
        const parsed = JSON.parse(readFileSync(countPath, "utf8")) as { count?: number };
        if (parsed.count === 2) return 1_000_850;
      } catch {
        // ignore
      }
      return 1_000_000;
    };
    const commitLossStore = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      lockStaleMs: 1_000,
      safetyMarginMs: 200,
      lockRenewIntervalMs: 10_000,
      lockTimeoutMs: 500,
    });
    await assert.rejects(() => commitLossStore.savePosterSnapshot(document), /Poster storage lock expired/);
    assert.equal(await countPosterSnapshots(storage), 2);
    assert.equal(JSON.parse(await readFile(countPath, "utf8")).count, 2);
    await stat(path.join(storage, ".poster-count.dirty"));
  } finally {
    Date.now = origNow;
    await rm(storage, { recursive: true, force: true });
  }
});

test("poster lock expired .reap cleanup never unlinks a concurrent replacement .reap guard", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-reap-race-"));
  const document = sampleDocument();
  const origNow = Date.now;
  try {
    const lockDir = path.join(storage, ".poster-write.lock");
    await mkdir(lockDir, { recursive: true });
    await writeFile(
      path.join(lockDir, "owner-stale.json"),
      JSON.stringify({ owner: "stale", expiresAt: 999_000 }),
      "utf8",
    );
    const reapDir = path.join(storage, ".poster-write.lock.reap");
    await mkdir(reapDir, { recursive: true });
    await writeFile(
      path.join(reapDir, "reaper-expired-reaper.json"),
      JSON.stringify({ reaperId: "expired-reaper", expiresAt: 1_000_020 }),
      "utf8",
    );

    let nowCalls = 0;
    let fakeNow = 1_000_000;
    Date.now = () => {
      nowCalls += 1;
      if (nowCalls <= 4) return fakeNow;
      if (nowCalls === 5) {
        // After reading expired-reaper, simulate another cleaner removing it and a 3rd reaper acquiring reapDir.
        rmSync(reapDir, { recursive: true, force: true });
        mkdirSync(reapDir, { recursive: true });
        writeFileSync(
          path.join(reapDir, "reaper-new-reaper.json"),
          JSON.stringify({ reaperId: "new-reaper", expiresAt: 1_060_000 }),
          "utf8",
        );
        fakeNow = 1_000_050;
        return fakeNow;
      }
      return fakeNow;
    };

    const store = createPosterStore({
      directory: () => storage,
      maxCount: 3,
      lockStaleMs: 120,
      reapGraceMs: 10,
      lockTimeoutMs: 30,
    });
    await assert.rejects(() => store.savePosterSnapshot(document), /Poster storage lock timeout/);
    assert.equal(nowCalls, 6);
    assert.deepEqual(await readdir(reapDir), ["reaper-new-reaper.json"]);
    assert.deepEqual(
      JSON.parse(await readFile(path.join(reapDir, "reaper-new-reaper.json"), "utf8")),
      { reaperId: "new-reaper", expiresAt: 1_060_000 },
    );
  } finally {
    Date.now = origNow;
    await rm(storage, { recursive: true, force: true });
  }
});
