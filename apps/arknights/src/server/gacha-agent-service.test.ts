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
