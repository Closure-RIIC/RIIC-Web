import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
