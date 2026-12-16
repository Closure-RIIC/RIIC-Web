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

test("parses Heybox JSON with 0-indexed rarity and 麒麟X夜刀 alias", () => {
  const heyboxPayload = {
    info: { uid: "863123456", lang: "zh-cn" },
    data: {
      "1700000000": {
        p: "中坚寻访",
        c: [
          ["麒麟X夜刀", 5, true],
          ["克洛丝", 2, false],
        ],
      },
    },
  };

  const preview = inspectGachaTransferPreview(heyboxPayload);
  assert.equal(preview.format, "heybox");
  assert.equal(preview.sourceUid, "863123456");
  assert.equal(preview.recordCount, 2);

  const parsed = parseGachaTransferPayload(heyboxPayload, lookup);
  assert.equal(parsed.format, "heybox");
  assert.equal(parsed.unknownOperators.length, 0);
  assert.equal(parsed.records.length, 2);
  // Sorted newest / highest pos first
  const yato = parsed.records.find((r) => r.pos === 0)!;
  assert.equal(yato.charId, "char_1029_yato2");
  assert.equal(yato.charName, "麒麟R夜刀");
  assert.equal(yato.stars, 6);
  assert.equal(yato.isNew, true);
  assert.equal(yato.timestamp, 1700000000000);
});

test("parses arkgacha.kwer.top bare map with 1-indexed stars and English operator names", () => {
  const arkgachaPayload = {
    "1714656890": {
      p: "何以为我",
      c: [
        ["深海色", 4, false],
        ["Kal'tsit", 6, true],
      ],
    },
  };

  const parsed = parseGachaTransferPayload(arkgachaPayload, lookup);
  assert.equal(parsed.format, "arkgacha");
  assert.equal(parsed.sourceUid, null);
  assert.equal(parsed.unknownOperators.length, 0);
  assert.equal(parsed.records.length, 2);

  const kaltsit = parsed.records.find((r) => r.pos === 1)!;
  assert.equal(kaltsit.charId, "char_003_kalts");
  assert.equal(kaltsit.charName, "凯尔希");
  assert.equal(kaltsit.stars, 6);

  const deepcolor = parsed.records.find((r) => r.pos === 0)!;
  assert.equal(deepcolor.charName, "深海色");
  assert.equal(deepcolor.stars, 4);
});

test("collects all unknown operators sorted and deduplicated for atomic rejection", () => {
  const badPayload = {
    info: { uid: "863123456" },
    data: {
      "1700000000": { p: "中坚寻访", c: [["凯尔希", 5, true], ["UnknownB", 5, true]] },
      "1700000010": { p: "中坚寻访", c: [["UnknownA", 4, true], ["UnknownB", 5, false]] },
    },
  };

  const parsed = parseGachaTransferPayload(badPayload, lookup);
  assert.deepEqual(parsed.unknownOperators, ["UnknownA", "UnknownB"]);
});

test("exports heybox-compatible and riic-web formats with lossless round-trip", () => {
  const history = {
    uid: "863123456",
    nickname: "青丘有狐#7171",
    fetchedAt: "2026-12-15T09:43:00.000Z",
    warnings: [],
    records: [
      {
        id: "normal:SINGLE_80_0_1:char_003_kalts:1796200000123:0",
        category: "normal",
        poolId: "SINGLE_80_0_1",
        poolName: "惊奇幻想夜",
        charId: "char_003_kalts",
        charName: "凯尔希",
        stars: 6,
        isNew: true,
        timestamp: 1796200000123,
        pos: 0,
      },
      {
        id: "normal:SINGLE_80_0_1:char_124_kroos:1796200000123:1",
        category: "normal",
        poolId: "SINGLE_80_0_1",
        poolName: "惊奇幻想夜",
        charId: "char_124_kroos",
        charName: "克洛丝",
        stars: 3,
        isNew: false,
        timestamp: 1796200000123,
        pos: 1,
      },
    ],
  };

  const heyboxOut = exportGachaHistory(history, "heybox-compatible", 1796500000);
  const heyboxObj = JSON.parse(heyboxOut.content);
  assert.equal(heyboxObj.info.uid, "863123456");
  assert.deepEqual(heyboxObj.data["1796200000"].c, [
    ["凯尔希", 5, true],
    ["克洛丝", 2, false],
  ]);

  const reimportedHeybox = parseGachaTransferPayload(heyboxObj, lookup);
  assert.equal(reimportedHeybox.records.length, 2);
  assert.equal(reimportedHeybox.unknownOperators.length, 0);

  const riicOut = exportGachaHistory(history, "riic-web", 1796500000);
  const riicObj = JSON.parse(riicOut.content);
  assert.equal(riicObj.schemaVersion, 1);
  const reimportedRiic = parseGachaTransferPayload(riicObj, lookup);
  assert.equal(reimportedRiic.format, "riic-web");
  assert.equal(reimportedRiic.records.length, 2);
  assert.equal(reimportedRiic.records[0].timestamp, 1796200000123);
});

test("ambiguous and unknown batches are discarded without affecting a unique match", () => {
  const c = [["克洛丝", 2, false]];
  const parsed = parseGachaTransferPayload({
    "1741811400": { p: "适合多种场合的强力干员", c },
    "1741811401": { p: "自火中归还", c },
    "1741811402": { p: "常驻标准寻访", c },
    "1741811403": { p: "未知寻访", c },
    "1741811404": { p: "惊奇幻想夜", c },
  }, lookup);
  assert.equal(parsed.discarded, true);
  assert.equal(parsed.stats.rawCount, 5);
  assert.deepEqual(parsed.records.map(r => r.poolId), ["SINGLE_59_0_1"]);
  const backup = { records: [{ ...parsed.records[0], poolId: "DOUBLE_59_0_2", poolName: "适合多种场合的强力干员" }] };
  assert.equal(parseGachaTransferPayload(backup, lookup).records[0].poolId, "DOUBLE_59_0_2");
  const ambiguous = parseGachaTransferPayload({ records: [{ ...backup.records[0], poolId: "" }] }, lookup);
  assert.equal(ambiguous.discarded, true);
  assert.equal(ambiguous.records.length, 0);
});
