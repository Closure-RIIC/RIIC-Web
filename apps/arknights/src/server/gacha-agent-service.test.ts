import assert from "node:assert/strict";
import test from "node:test";
import type { GachaHistory, GachaRecord } from "@riic/arknights-domain/gacha-history";
import { analyzeGachaHistory } from "../gacha-analytics.ts";
import {
  computeAgentGachaSummaryFromHistory,
  queryAgentGachaRecordsFromHistory,
} from "./gacha-agent-service.ts";

function buildFixtureHistory(): GachaHistory {
  const records: GachaRecord[] = [
    // Pool 1: LIMITED_47_0_1 (known limited banner)
    {
      id: "limited:LIMITED_47_0_1:char_124_kroos:1765000000000:0",
      category: "limited",
      poolId: "LIMITED_47_0_1",
      poolName: "测试限定池",
      charId: "char_124_kroos",
      charName: "克洛丝",
      stars: 3,
      isNew: false,
      timestamp: 1765000000000,
      pos: 0,
    },
    {
      id: "limited:LIMITED_47_0_1:char_003_kalts:1765000000000:1",
      category: "limited",
      poolId: "LIMITED_47_0_1",
      poolName: "测试限定池",
      charId: "char_003_kalts",
      charName: "凯尔希",
      stars: 6,
      isNew: true,
      timestamp: 1765000000000,
      pos: 1,
    },
    // Pool 2: CLASSIC_37_0_1 (known classic banner: six=["赫拉格","煌"])
    {
      id: "classic:CLASSIC_37_0_1:char_017_huang:1765100000000:0",
      category: "classic",
      poolId: "CLASSIC_37_0_1",
      poolName: "中坚寻访",
      charId: "char_017_huang",
      charName: "煌",
      stars: 6,
      isNew: false,
      timestamp: 1765100000000,
      pos: 0,
    },
    {
      id: "classic:CLASSIC_37_0_1:char_003_kalts:1765100010000:0",
      category: "classic",
      poolId: "CLASSIC_37_0_1",
      poolName: "中坚寻访",
      charId: "char_003_kalts",
      charName: "凯尔希",
      stars: 6,
      isNew: false,
      timestamp: 1765100010000,
      pos: 0,
    },
  ];
  return {
    uid: "863123456",
    nickname: "青丘有狐#7171",
    fetchedAt: "2026-12-15T10:00:00.000Z",
    warnings: [],
    records,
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
  assert.equal(
    summary.overview.career.sixAverage,
    Math.round((expected.career.sixAverage ?? 0) * 100) / 100,
  );
  assert.equal(summary.recentSixStars.length, 3);
});

test("queryAgentGachaRecordsFromHistory filters by operatorName, onlyOffBanner, poolKind, and paginates", () => {
  const history = buildFixtureHistory();

  // Filter off-banner six-stars in classic pool: 凯尔希 is off-banner in CLASSIC_37_0_1 (UP: 赫拉格, 煌)
  const offBannerClassic = queryAgentGachaRecordsFromHistory(history, {
    poolKind: "classic",
    onlyOffBanner: true,
    groupBy: "six_star_pulls",
  });
  assert.equal(offBannerClassic.hasArchive, true);
  assert.equal(offBannerClassic.groupBy, "six_star_pulls");
  assert.equal(offBannerClassic.totalMatched, 1);
  assert.equal(offBannerClassic.items[0].charName, "凯尔希");
  assert.equal(offBannerClassic.items[0].offBanner, true);

  // Group by pool and paginate
  const byPool = queryAgentGachaRecordsFromHistory(history, {
    groupBy: "pool",
    limit: 1,
    offset: 0,
  });
  assert.equal(byPool.hasArchive, true);
  assert.equal(byPool.groupBy, "pool");
  assert.equal(byPool.totalMatched, 2);
  assert.equal(byPool.returnedCount, 1);
  assert.equal(byPool.nextOffset, 1);
});

test("queryAgentGachaRecordsFromHistory caps limit to 50", () => {
  const manyRecords: GachaRecord[] = Array.from({ length: 70 }, (_, idx) => ({
    id: `classic:CLASSIC_37_0_1:char_017_huang:${1765000000000 + idx * 1000}:0`,
    category: "classic",
    poolId: "CLASSIC_37_0_1",
    poolName: "中坚寻访",
    charId: "char_017_huang",
    charName: "煌",
    stars: 6,
    isNew: false,
    timestamp: 1765000000000 + idx * 1000,
    pos: 0,
  }));
  const result = queryAgentGachaRecordsFromHistory(
    { uid: "863123456", nickname: "test", fetchedAt: "2026-12-15T10:00:00.000Z", warnings: [], records: manyRecords },
    { groupBy: "six_star_pulls", limit: 999 },
  );
  assert.equal(result.hasArchive, true);
  assert.equal(result.returnedCount, 50);
  assert.equal(result.nextOffset, 50);
});
