import assert from "node:assert/strict";
import test from "node:test";
import operatorCatalogJson from "./generated/arkntools/operator-catalog.json" with { type: "json" };
import operatorEnglishNamesJson from "./generated/operator-english-names.json" with { type: "json" };
import {
  createOperatorLookup,
  exportGachaHistory,
  inspectGachaTransferPreview,
  parseGachaTransferPayload,
} from "./gacha-transfer.ts";

const lookup = createOperatorLookup(
  operatorCatalogJson as ReadonlyArray<{ id: string; name: string; rarity: number }>,
  operatorEnglishNamesJson as Readonly<Record<string, string>>,
);

const sampleRecord = {
  id: "synthetic",
  category: "classic",
  poolId: "CLASSIC_44_0_1",
  poolName: "中坚寻访",
  charId: "char_124_kroos",
  charName: "克洛丝",
  stars: 3,
  isNew: false,
  timestamp: 1700000000123,
  pos: 0,
};

const sampleHistory = {
  uid: "123456",
  nickname: "synthetic",
  fetchedAt: "2026-12-15T09:43:00.000Z",
  warnings: [],
};

test("parses Heybox JSON with 0-indexed rarity and 麒麟X夜刀 alias", () => {
  const payload = {
    info: { uid: "863123456", lang: "zh-cn" },
    data: {
      "1700000000": { p: "中坚寻访", c: [["麒麟X夜刀", 5, true], ["克洛丝", 2, false]] },
    },
  };
  const preview = inspectGachaTransferPreview(payload);
  assert.equal(preview.format, "heybox");
  assert.equal(preview.sourceUid, "863123456");
  assert.equal(preview.recordCount, 2);

  const parsed = parseGachaTransferPayload(payload, lookup);
  assert.equal(parsed.format, "heybox");
  assert.equal(parsed.unknownOperators.length, 0);
  const yato = parsed.records.find((r) => r.pos === 0)!;
  assert.deepEqual([yato.charId, yato.charName, yato.stars, yato.isNew, yato.timestamp],
    ["char_1029_yato2", "麒麟R夜刀", 6, true, 1700000000000]);
});

test("parses arkgacha.kwer.top bare map with 1-indexed stars and English operator names", () => {
  const parsed = parseGachaTransferPayload({
    "1714656890": { p: "何以为我", c: [["深海色", 4, false], ["Kal'tsit", 6, true]] },
  }, lookup);
  assert.equal(parsed.format, "arkgacha");
  assert.equal(parsed.sourceUid, null);
  assert.equal(parsed.unknownOperators.length, 0);
  const kaltsit = parsed.records.find((r) => r.pos === 1)!;
  assert.deepEqual([kaltsit.charId, kaltsit.charName, kaltsit.stars], ["char_003_kalts", "凯尔希", 6]);
  assert.equal(parsed.records.find((r) => r.pos === 0)!.stars, 4);
});

test("collects all unknown operators sorted and deduplicated for atomic rejection", () => {
  const parsed = parseGachaTransferPayload({
    info: { uid: "863123456" },
    data: {
      "1700000000": { p: "中坚寻访", c: [["凯尔希", 5, true], ["UnknownB", 5, true]] },
      "1700000010": { p: "中坚寻访", c: [["UnknownA", 4, true], ["UnknownB", 5, false]] },
    },
  }, lookup);
  assert.deepEqual(parsed.unknownOperators, ["UnknownA", "UnknownB"]);
});

test("ambiguous and unknown batches without pi are discarded without affecting unique or pi-tagged matches", () => {
  const c = [["克洛丝", 2, false]];
  const parsed = parseGachaTransferPayload({
    "1741811400": { p: "适合多种场合的强力干员", c },
    "1741811401": { p: "自火中归还", c },
    "1741811402": { p: "常驻标准寻访", c },
    "1741811403": { p: "未知寻访", c },
    "1741811404": { p: "惊奇幻想夜", c },
    "1741811405": { p: "适合多种场合的强力干员", pi: "DOUBLE_59_0_2", ci: "normal", c },
  }, lookup);
  assert.equal(parsed.discarded, true);
  assert.equal(parsed.stats.rawCount, 6);
  assert.deepEqual(parsed.records.map((r) => r.poolId), ["DOUBLE_59_0_2", "SINGLE_59_0_1"]);

  // Legacy RIIC-Web JSON backups remain importable.
  const backup = { records: [{ ...parsed.records[0], poolId: "DOUBLE_59_0_2", poolName: "适合多种场合的强力干员" }] };
  const importedBackup = parseGachaTransferPayload(backup, lookup);
  assert.equal(importedBackup.format, "riic-web");
  assert.equal(importedBackup.records[0].poolId, "DOUBLE_59_0_2");

  const ambiguous = parseGachaTransferPayload({ records: [{ ...backup.records[0], poolId: "" }] }, lookup);
  assert.equal(ambiguous.discarded, true);
  assert.equal(ambiguous.records.length, 0);
});

test("exports unified ArkGacha format with pi/ci for lossless round-trip including overlapping or new pools", () => {
  const overlapping = {
    ...sampleRecord, timestamp: 1741811400456, category: "normal", poolId: "DOUBLE_59_0_2", poolName: "适合多种场合的强力干员",
  };
  const secondDraw = { ...sampleRecord, pos: 1, charId: "char_003_kalts", charName: "凯尔希", stars: 6, isNew: true };
  const result = exportGachaHistory({ ...sampleHistory, records: [overlapping, secondDraw, sampleRecord] }, 1700000000);
  assert.equal(result.filename, "arknights-gacha-123456-20231115.json");
  assert.equal(result.mimeType, "application/json");
  const payload = JSON.parse(result.content);
  assert.deepEqual(payload, {
    "1700000000.123": { p: "中坚寻访", pi: "CLASSIC_44_0_1", ci: "classic", c: [["克洛丝", 2, 0], ["凯尔希", 5, 1]] },
    "1741811400.456": { p: "适合多种场合的强力干员", pi: "DOUBLE_59_0_2", ci: "normal", c: [["克洛丝", 2, 0]] },
  });

  const reimported = parseGachaTransferPayload(payload, lookup);
  assert.equal(reimported.format, "arkgacha");
  assert.equal(reimported.sourceUid, null);
  assert.equal(reimported.discarded, false);
  assert.deepEqual(
    reimported.records.map(({ timestamp, pos, category, poolId, charId, stars, isNew }) =>
      [timestamp, pos, category, poolId, charId, stars, isNew]),
    [
      [1741811400456, 0, "normal", "DOUBLE_59_0_2", "char_124_kroos", 3, false],
      [1700000000123, 1, "classic", "CLASSIC_44_0_1", "char_003_kalts", 6, true],
      [1700000000123, 0, "classic", "CLASSIC_44_0_1", "char_124_kroos", 3, false],
    ],
  );
});

test("rejects distinct pools sharing one millisecond on export", () => {
  const differentPool = { ...sampleRecord, poolId: "DOUBLE_59_0_2" };
  assert.throws(
    () => exportGachaHistory({ ...sampleHistory, records: [sampleRecord, differentPool] }),
    /同一毫秒内存在不同卡池/,
  );
});

test("preserves milliseconds when a decimal seconds key rounds down in floating point", (t) => {
  t.mock.method(Date, "now", () => 2147483649000);
  const later = { ...sampleRecord, timestamp: 2147483648002 };
  const payload = JSON.parse(exportGachaHistory({ ...sampleHistory, records: [later] }).content);
  assert.deepEqual(Object.keys(payload), ["2147483648.002"]);
  assert.equal(inspectGachaTransferPreview(payload).earliestTimestamp, later.timestamp);
});
