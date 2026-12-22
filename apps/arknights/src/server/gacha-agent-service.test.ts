import assert from "node:assert/strict";
import test from "node:test";
import type { GachaHistory, GachaRecord } from "@riic/arknights-domain/gacha-history";
import { analyzeGachaHistory } from "../gacha-analytics.ts";
import { computeAgentGachaSummaryFromHistory, queryAgentGachaRecordsFromHistory } from "./gacha-agent-service.ts";

function draw(
  category: string, poolId: string, poolName: string, charId: string, charName: string,
  stars: number, timestamp: number, pos = 0, isNew = false,
): GachaRecord {
  return { id: `${category}:${poolId}:${charId}:${timestamp}:${pos}`, category, poolId, poolName, charId, charName, stars, isNew, timestamp, pos };
}

function buildFixtureHistory(): GachaHistory {
  return {
    uid: "863123456",
    nickname: "青丘有狐#7171",
    fetchedAt: "2026-12-15T10:00:00.000Z",
    warnings: [],
    records: [
      draw("limited", "LIMITED_47_0_1", "测试限定池", "char_124_kroos", "克洛丝", 3, 1765000000000, 0, false),
      draw("limited", "LIMITED_47_0_1", "测试限定池", "char_003_kalts", "凯尔希", 6, 1765000000000, 1, true),
      // CLASSIC_37_0_1 UP six-stars: ["赫拉格", "煌"]
      draw("classic", "CLASSIC_37_0_1", "中坚寻访", "char_017_huang", "煌", 6, 1765100000000, 0, false),
      draw("classic", "CLASSIC_37_0_1", "中坚寻访", "char_003_kalts", "凯尔希", 6, 1765100010000, 0, false),
    ],
  };
}

test("computeAgentGachaSummaryFromHistory matches analyzeGachaHistory metrics", () => {
  const history = buildFixtureHistory();
  const now = 1765200000000;
  const expected = analyzeGachaHistory(history.records, now);
  const summary = computeAgentGachaSummaryFromHistory(history, { now });

  assert.equal(summary.hasArchive, true);
  assert.equal(summary.overview.totalDraws, history.records.length);
  assert.equal(summary.overview.orundumEquivalent, history.records.length * 600);
  assert.equal(summary.overview.starCounts.six, 3);
  assert.equal(summary.overview.starCounts.three, 1);
  assert.equal(summary.overview.career.sixAverage, Math.round((expected.career.sixAverage ?? 0) * 100) / 100);
  assert.equal(summary.recentSixStars.length, 3);
});

test("queryAgentGachaRecordsFromHistory filters by operatorName, onlyOffBanner, poolKind, and paginates", () => {
  const history = buildFixtureHistory();

  const offBannerClassic = queryAgentGachaRecordsFromHistory(history, {
    poolKind: "classic", onlyOffBanner: true, groupBy: "six_star_pulls",
  });
  assert.equal(offBannerClassic.groupBy, "six_star_pulls");
  assert.equal(offBannerClassic.totalMatched, 1);
  assert.equal(offBannerClassic.items[0].charName, "凯尔希");
  assert.equal(offBannerClassic.items[0].offBanner, true);

  const byPool = queryAgentGachaRecordsFromHistory(history, { groupBy: "pool", limit: 1, offset: 0 });
  assert.equal(byPool.groupBy, "pool");
  assert.deepEqual([byPool.totalMatched, byPool.returnedCount, byPool.nextOffset], [2, 1, 1]);
});

test("queryAgentGachaRecordsFromHistory caps limit to 50", () => {
  const records = Array.from({ length: 70 }, (_, i) =>
    draw("classic", "CLASSIC_37_0_1", "中坚寻访", "char_017_huang", "煌", 6, 1765000000000 + i * 1000));
  const result = queryAgentGachaRecordsFromHistory(
    { uid: "863123456", nickname: "test", fetchedAt: "2026-12-15T10:00:00.000Z", warnings: [], records },
    { groupBy: "six_star_pulls", limit: 999 },
  );
  assert.deepEqual([result.returnedCount, result.nextOffset], [50, 50]);
});

test("summary scopes statistics to the selected range but keeps live pity across banners", () => {
  const history = buildFixtureHistory();
  const now = Date.parse("2026-12-16T12:00:00+08:00");
  const day = 86_400_000;
  const old = now - 40 * day;
  history.records = [
    draw("classic", "CLASSIC_DOUBLE_78_0_2", "中坚寻访", "char_017_huang", "煌", 6, old),
    ...Array.from({ length: 55 }, (_, i) => draw(
      "classic", i < 50 ? "CLASSIC_DOUBLE_78_0_2" : "CLASSIC_DOUBLE_80_0_1",
      "中坚寻访", "char_124_kroos", "克洛丝", 3, (i < 50 ? old : now - day) + (i + 1) * 1000,
    )),
  ];
  const summary = computeAgentGachaSummaryFromHistory(history, { timeRange: "30d", now });
  assert.equal(summary.overview.totalDraws, 5);
  assert.equal(summary.byKind.find(k => k.id === "classic")?.sixCount, 0);
  assert.deepEqual(summary.recentSixStars, []);
  const track = summary.pityTracks.find(t => t.id === "classic");
  assert.deepEqual([track?.count, track?.atLeast, track?.probability], [55, false, 14]);
  const empty = computeAgentGachaSummaryFromHistory(history, { timeRange: "30d", now: now + 31 * day });
  assert.equal(empty.overview.totalDraws, 0);
  assert.deepEqual(empty.pityTracks.find(t => t.id === "classic"), track);
});

test("a recent six-star retains its full per-pool pull interval across the time boundary", () => {
  const history = buildFixtureHistory();
  const now = Date.parse("2026-12-16T12:00:00+08:00");
  const boundary = now - 30 * 86_400_000;
  history.records = [
    draw("classic", "CLASSIC_37_0_1", "中坚寻访", "char_124_kroos", "克洛丝", 3, boundary - 1000),
    draw("classic", "CLASSIC_37_0_1", "中坚寻访", "char_017_huang", "煌", 6, boundary),
  ];
  const summary = computeAgentGachaSummaryFromHistory(history, { timeRange: "30d", now });
  assert.equal(summary.overview.totalDraws, 1);
  assert.equal(summary.recentSixStars[0].drawCount, 2);
});

test("pool filters must match the same six-star while totals include the whole matching pool", () => {
  const history = buildFixtureHistory();
  history.records.push(draw("classic", "CLASSIC_37_0_1", "中坚寻访", "char_124_kroos", "克洛丝", 3, 1765100020000));
  const filter = { poolKind: "classic", onlyOffBanner: true } as const;
  for (const groupBy of ["pool", "six_star_pulls"] as const) {
    const query = (operatorName: string) => queryAgentGachaRecordsFromHistory(history, { ...filter, groupBy, operatorName });
    assert.equal(query("煌").totalMatched, 0);
    assert.equal(query("克洛丝").totalMatched, 0);
    assert.equal(query("凯尔希").totalMatched, 1);
    assert.equal(query(" CHAR_003_KALTS ").totalMatched, 1);
  }
  const result = queryAgentGachaRecordsFromHistory(history, { ...filter, operatorName: "凯尔希", groupBy: "pool" });
  assert.equal(result.groupBy, "pool");
  assert.deepEqual([result.items[0].draws, result.items[0].sixCount, result.items[0].offCount], [3, 2, 1]);
});

test("pool lookup preserves empty six-star groups and does not treat unknown UP as off-banner", () => {
  const history = buildFixtureHistory();
  history.records = [
    draw("other", "unknown", "未知卡池", "char_017_huang", "煌", 6, 1765100000000),
    draw("classic", "CLASSIC_37_0_1", "中坚寻访", "char_124_kroos", "克洛丝", 3, 1765100020000),
  ];
  assert.equal(queryAgentGachaRecordsFromHistory(history, { groupBy: "pool" }).totalMatched, 2);
  assert.equal(queryAgentGachaRecordsFromHistory(history, { groupBy: "pool", onlyOffBanner: true }).totalMatched, 0);
});
