import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createManualScheduleDraft } from "../manual-schedule.ts";
import { createPosterDocument } from "../schedule-poster-document.ts";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import { createSchedulePoster, getSchedulePoster } from "./schedule-poster-api.ts";
import { assertPosterStorageCapacity } from "./schedule-poster-store.ts";

const layoutJson = JSON.parse(readFileSync(new URL("../../../../packages/arknights-domain/src/layouts/252.json", import.meta.url), "utf8")) as BaseBlueprint;

test("site capacity admits the 300,000th entry and rejects writes at or above the limit", () => {
  assert.doesNotThrow(() => assertPosterStorageCapacity(299_999));
  assert.throws(() => assertPosterStorageCapacity(300_000), /作业库已满/);
  assert.throws(() => assertPosterStorageCapacity(300_001), /作业库已满/);
});

test("Nitro poster API saves past the old limit and reads both new and existing codes", async () => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "riic-poster-api-"));
  const previous = process.env.SCHEDULE_POSTER_STORAGE_DIR;
  process.env.SCHEDULE_POSTER_STORAGE_DIR = storage;
  const draft = createManualScheduleDraft([12, 12]);
  draft.shifts[0]!.rooms.trade_1 = { operators: ["阿米娅", "巫恋", null] };
  const document = createPosterDocument(layoutJson, draft, [
    { id: "char_002_amiya", name: "阿米娅", elite: 2, level: 73, own: true, potential: 4, rarity: 5 },
    { id: "char_254_vodfox", name: "巫恋", elite: 1, level: 42, own: true, potential: 2, rarity: 5 },
    { id: "char_348_ceylon", name: "锡兰", elite: 1, level: 26, own: false, potential: 1, rarity: 5 },
  ]);
  try {
    const rejected = await createSchedulePoster(new Request("http://localhost/api/schedule-posters", {
      method: "POST",
      headers: { Origin: "https://elsewhere.example" },
      body: JSON.stringify(document),
    }));
    assert.equal(rejected.status, 403);

    // Reproduce a site that already reached the previous 1,000-entry limit.
    const previousContent = JSON.stringify(document);
    for (let start = 0; start < 1000; start += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, offset) => {
        const code = (start + offset).toString(16).padStart(12, "0");
        return writeFile(path.join(storage, `${code}.json`), previousContent);
      }));
    }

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

    const legacy = await getSchedulePoster(new Request("http://localhost/api/schedule-posters?code=000000000001"));
    assert.equal(legacy.status, 200);
    assert.deepEqual((await legacy.json()).document, document);
  } finally {
    if (previous === undefined) delete process.env.SCHEDULE_POSTER_STORAGE_DIR;
    else process.env.SCHEDULE_POSTER_STORAGE_DIR = previous;
    await rm(storage, { recursive: true, force: true });
  }
});
