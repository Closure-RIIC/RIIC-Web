import assert from "node:assert/strict";
import test from "node:test";
import {
  listGachaImportBatches,
  mergeStoredGachaRecords,
  type StoredGachaRecord,
} from "@riic/arknights-domain/gacha-history";
import { decodeGachaRecords, encodeGachaRecords } from "./gacha-compact-codec.ts";

function makeRecord(overrides: Partial<StoredGachaRecord> = {}): StoredGachaRecord {
  const category = overrides.category ?? "normal";
  const poolId = overrides.poolId ?? "SINGLE_75_0_1";
  const charId = overrides.charId ?? "char_003_kalts";
  const charName = overrides.charName ?? "凯尔希";
  const timestamp = overrides.timestamp ?? 1765000000123;
  const pos = overrides.pos ?? 0;
  return {
    id: `${category}:${poolId}:${charId}:${timestamp}:${pos}`,
    category,
    poolId,
    poolName: overrides.poolName ?? "惊奇幻想夜",
    charId,
    charName,
    stars: overrides.stars ?? 6,
    isNew: overrides.isNew ?? true,
    timestamp,
    pos,
    source: overrides.source ?? "official",
    ...(overrides.importBatch && { importBatch: overrides.importBatch }),
  };
}

test("encodeGachaRecords and decodeGachaRecords preserve all fields losslessly", () => {
  const records: StoredGachaRecord[] = [
    makeRecord({ timestamp: 1765000000123, pos: 0, stars: 6, isNew: true, source: "official" }),
    makeRecord({ timestamp: 1765000000123, pos: 1, charId: "char_102_texas", charName: "德克萨斯", stars: 5, isNew: false, source: "browser" }),
    makeRecord({ timestamp: 1765000060000, pos: 0, charId: "char_286_cast3", charName: "克洛丝", stars: 3, isNew: false, source: "import" }),
  ];
  const decoded = decodeGachaRecords(encodeGachaRecords(records));
  const expected = [...records].sort((a, b) => b.timestamp - a.timestamp || b.pos - a.pos);
  assert.deepEqual(decoded, expected);
});

test("10,000 synthetic pulls compress below 50 KB with brotli", () => {
  const chars = [
    ["char_003_kalts", "凯尔希", 6],
    ["char_102_texas", "德克萨斯", 5],
    ["char_124_kroos", "克洛丝", 3],
    ["char_130_doberm", "杜宾", 4],
    ["char_122_beagle", "米格鲁", 3],
  ] as const;
  const pools = [
    ["SINGLE_75_0_1", "惊奇幻想夜", "normal"],
    ["LIMITED_76_0_1", "限定寻访", "limited"],
    ["CLASSIC_68_0_2", "中坚寻访", "classic"],
  ] as const;

  const records: StoredGachaRecord[] = [];
  for (let batch = 0; batch < 1000; batch += 1) {
    const [poolId, poolName, category] = pools[batch % pools.length];
    const ts = 1700000000000 + batch * 3600_000;
    for (let pos = 0; pos < 10; pos += 1) {
      const [charId, charName, stars] = chars[(batch + pos) % chars.length];
      records.push(makeRecord({
        category, poolId, poolName, charId, charName, stars,
        isNew: batch === 0 && pos < 5, timestamp: ts, pos,
        source: batch % 2 === 0 ? "official" : "import",
      }));
    }
  }

  const blob = encodeGachaRecords(records);
  assert.ok(blob.byteLength < 50 * 1024, `Expected < 50KB, got ${blob.byteLength} bytes`);
  assert.equal(decodeGachaRecords(blob).length, 10_000);
});

test("mergeStoredGachaRecords deduplicates second-precision imports against millisecond official pulls", () => {
  const official = makeRecord({ timestamp: 1765000000456, pos: 3, source: "official" });
  const imported = makeRecord({ category: "import", poolId: "", timestamp: 1765000000000, pos: 3, source: "import" });

  const keepOfficial = mergeStoredGachaRecords([official], [imported]);
  assert.deepEqual([keepOfficial.records.length, keepOfficial.addedCount, keepOfficial.skippedDuplicateCount], [1, 0, 1]);
  assert.deepEqual([keepOfficial.records[0].timestamp, keepOfficial.records[0].source], [1765000000456, "official"]);

  const upgraded = mergeStoredGachaRecords([imported], [official]);
  assert.deepEqual([upgraded.records.length, upgraded.addedCount, upgraded.skippedDuplicateCount], [1, 0, 0]);
  assert.deepEqual([upgraded.records[0].timestamp, upgraded.records[0].source], [1765000000456, "official"]);
});

test("a repeated file at another precision never claims a batch, and an official refresh takes ownership", () => {
  const batch = { id: "first", importedAt: "2026-01-01T00:00:00Z" };
  const first = makeRecord({ timestamp: 1765000000000, source: "import", importBatch: batch });
  const second = makeRecord({ timestamp: 1765000000123, source: "import", importBatch: { ...batch, id: "second" } });
  const saved = decodeGachaRecords(encodeGachaRecords([first]));
  assert.deepEqual(saved, [first]);

  const repeated = mergeStoredGachaRecords(saved, [second]);
  assert.deepEqual(listGachaImportBatches(repeated.records), [{ ...batch, recordCount: 1 }]);
  assert.equal(repeated.skippedDuplicateCount, 1);
  assert.equal(mergeStoredGachaRecords([second], [first]).addedCount, 0);

  const official = makeRecord({ timestamp: second.timestamp });
  const confirmed = mergeStoredGachaRecords(repeated.records, [official]);
  assert.deepEqual(confirmed.records, [official]);
  assert.deepEqual(listGachaImportBatches(confirmed.records), []);
});

test("distinct official pulls in one second survive migration and a later correction", () => {
  const one = makeRecord({ timestamp: 1765000000000 });
  const two = makeRecord({ timestamp: 1765000000345 });
  const merged = mergeStoredGachaRecords([one, two], [{ ...two, isNew: false }]);
  assert.deepEqual(merged.records, [{ ...two, isNew: false }, one]);
});
