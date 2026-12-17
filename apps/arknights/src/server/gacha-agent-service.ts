import {
  groupGachaPools,
  groupGachaSixStarIntervals,
  type GachaHistory,
  type GachaRecord,
} from "@riic/arknights-domain/gacha-history";
import {
  analyzeGachaHistory,
  gachaLuck,
  gachaPoolKind,
  gachaStatistics,
  gachaUpResult,
  type GachaPoolKind,
} from "../gacha-analytics.ts";

export type AgentGachaTimeRange = "all" | "30d" | "90d" | "180d" | "365d";
export type AgentGachaArchiveRef = { uid: string; nickname: string };
export type AgentGachaQueryInput = {
  uid?: string;
  groupBy?: "pool" | "six_star_pulls";
  poolKind?: GachaPoolKind;
  poolQuery?: string;
  operatorName?: string;
  onlyOffBanner?: boolean;
  fromDate?: string;
  toDate?: string;
  limit?: number;
  offset?: number;
};

const TIME_RANGE_DAYS: Record<Exclude<AgentGachaTimeRange, "all">, number> = {
  "30d": 30, "90d": 90, "180d": 180, "365d": 365,
};
const SHANGHAI_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});

function formatDateShanghai(ms: number): string {
  return SHANGHAI_DATE.format(ms);
}

function roundOrNull(value: number | null, digits = 2): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function extractSixStarPulls(records: readonly GachaRecord[], since = -Infinity) {
  const events: Array<{
    charId: string;
    charName: string;
    poolId: string;
    poolName: string;
    poolKind: GachaPoolKind;
    timestamp: number;
    drawCount: number;
    offBanner: boolean;
    isNew: boolean;
    multiSixStarCount: number;
  }> = [];
  for (const pool of groupGachaPools([...records])) {
    if (pool.latest < since) continue;
    for (const interval of groupGachaSixStarIntervals(pool.records)) {
      const six = interval.sixStar;
      if (!six || six.timestamp < since) continue;
      events.push({
        charId: six.charId,
        charName: six.charName,
        poolId: six.poolId,
        poolName: six.poolName,
        poolKind: gachaPoolKind(six.poolId),
        timestamp: six.timestamp,
        drawCount: interval.drawCount,
        offBanner: interval.offBanner,
        isNew: six.isNew,
        multiSixStarCount: interval.multiSixStarCount,
      });
    }
  }
  return events.sort((a, b) => b.timestamp - a.timestamp);
}

export function computeAgentGachaSummaryFromHistory(
  history: GachaHistory,
  options: { timeRange?: AgentGachaTimeRange; availableArchives?: AgentGachaArchiveRef[]; now?: number } = {},
) {
  const now = options.now ?? Date.now();
  const timeRange = options.timeRange ?? "all";
  const availableArchives = options.availableArchives ?? [{ uid: history.uid, nickname: history.nickname }];
  const since = timeRange === "all" ? -Infinity : now - TIME_RANGE_DAYS[timeRange] * 86_400_000;
  const records = timeRange === "all" ? history.records : history.records.filter((r) => r.timestamp >= since);

  const analysis = analyzeGachaHistory(records, now, history.records);
  const careerLuck = gachaLuck(analysis.career.sixAverage);
  const currentLuck = gachaLuck(analysis.current.sixAverage);
  const starCounts = { six: 0, five: 0, four: 0, three: 0 };
  let latestAt: number | null = null;
  for (const r of records) {
    if (r.stars === 6) starCounts.six += 1;
    else if (r.stars === 5) starCounts.five += 1;
    else if (r.stars === 4) starCounts.four += 1;
    else if (r.stars === 3) starCounts.three += 1;
    if (latestAt === null || r.timestamp > latestAt) latestAt = r.timestamp;
  }

  return {
    hasArchive: true as const,
    uid: history.uid,
    nickname: history.nickname,
    timeRange,
    fetchedAt: history.fetchedAt,
    availableArchives,
    overview: {
      totalDraws: records.length,
      orundumEquivalent: records.length * 600,
      startedAt: analysis.startedAt === null ? null : formatDateShanghai(analysis.startedAt),
      latestAt: latestAt === null ? null : formatDateShanghai(latestAt),
      starCounts,
      career: {
        sixAverage: roundOrNull(analysis.career.sixAverage),
        upAverage: roundOrNull(analysis.career.upAverage),
        offRate: roundOrNull(analysis.career.offRate, 4),
        luckScore: roundOrNull(careerLuck?.score ?? null, 1),
        luckLabel: careerLuck?.label ?? null,
      },
      current: {
        draws: analysis.current.draws,
        sixAverage: roundOrNull(analysis.current.sixAverage),
        luckScore: roundOrNull(currentLuck?.score ?? null, 1),
        luckLabel: currentLuck?.label ?? null,
      },
    },
    byKind: analysis.kinds.map((k) => ({
      id: k.id as "limited" | "standard" | "classic" | "other",
      label: k.label,
      draws: k.draws,
      sixCount: k.sixCount,
      upCount: k.upCount,
      offCount: k.offCount,
      unknownSixCount: k.unknownSixCount,
      sixAverage: roundOrNull(k.sixAverage),
      upAverage: roundOrNull(k.upAverage),
      offRate: roundOrNull(k.offRate, 4),
    })),
    pityTracks: analysis.pityTracks,
    achievements: {
      multiSix: analysis.achievements.multiSix.map(([countInTenPull, occurrences]) => ({ countInTenPull, occurrences })),
      longestUpStreak: analysis.achievements.longestUpStreak,
      fullSparks: analysis.achievements.fullSparks,
    },
    recentSixStars: extractSixStarPulls(history.records, since).slice(0, 10).map(({ charName, poolName, poolKind, timestamp, drawCount, offBanner, isNew }) => ({
      charName, poolName, poolKind, date: formatDateShanghai(timestamp), drawCount, offBanner, isNew,
    })),
    warnings: history.warnings,
  };
}

function paginate<G extends "pool" | "six_star_pulls", T>(
  history: GachaHistory, groupBy: G, all: T[], offset: number, limit: number,
) {
  const items = all.slice(offset, offset + limit);
  return {
    hasArchive: true as const,
    uid: history.uid,
    nickname: history.nickname,
    groupBy,
    totalMatched: all.length,
    returnedCount: items.length,
    nextOffset: offset + items.length < all.length ? offset + items.length : null,
    items,
  };
}

export function queryAgentGachaRecordsFromHistory(history: GachaHistory, input: AgentGachaQueryInput = {}) {
  const limit = Math.max(1, Math.min(50, input.limit ?? 20));
  const offset = Math.max(0, input.offset ?? 0);
  const fromMs = input.fromDate ? Date.parse(`${input.fromDate}T00:00:00.000+08:00`) : null;
  const toMs = input.toDate ? Date.parse(`${input.toDate}T23:59:59.999+08:00`) : null;
  const poolNeedle = input.poolQuery?.trim().toLowerCase() ?? null;
  const opNeedle = input.operatorName?.trim().toLowerCase() ?? null;

  const matchesScope = (poolId: string, poolName: string, timestamp: number) => {
    const kind = gachaPoolKind(poolId);
    if (input.poolKind && (input.poolKind === "limited" ? kind !== "limited" && kind !== "linkage" : kind !== input.poolKind)) return false;
    if (poolNeedle && !poolName.toLowerCase().includes(poolNeedle) && !poolId.toLowerCase().includes(poolNeedle)) return false;
    if (fromMs !== null && timestamp < fromMs) return false;
    if (toMs !== null && timestamp > toMs) return false;
    return true;
  };

  const matchesSix = (six: Pick<GachaRecord, "charName" | "charId">, offBanner: boolean) =>
    (!opNeedle || six.charName.toLowerCase().includes(opNeedle) || six.charId.toLowerCase().includes(opNeedle))
    && (!input.onlyOffBanner || offBanner);

  if (input.groupBy === "pool") {
    const filtered = history.records.filter((r) => matchesScope(r.poolId, r.poolName, r.timestamp));
    // Match one event, then summarize the entire in-scope pool, including lower rarities.
    const pools = groupGachaPools(filtered).filter((pool) =>
      (!opNeedle && !input.onlyOffBanner)
      || pool.records.some((r) => r.stars === 6 && matchesSix(r, gachaUpResult(r) === "off")),
    ).map((pool) => {
      const stats = gachaStatistics(pool.records);
      const poolId = pool.records[0]?.poolId ?? "";
      return {
        poolId,
        poolName: pool.name,
        poolKind: gachaPoolKind(poolId),
        period: pool.period,
        draws: stats.draws,
        sixCount: stats.sixCount,
        upCount: stats.upCount,
        offCount: stats.offCount,
        sixAverage: roundOrNull(stats.sixAverage),
        upAverage: roundOrNull(stats.upAverage),
        sixStarNames: pool.records.filter((r) => r.stars === 6).map((r) => r.charName),
      };
    });
    return paginate(history, "pool", pools, offset, limit);
  }

  // Compute intervals per pool FIRST so drawCount reflects true pool-level pull distance.
  const matched = extractSixStarPulls(history.records).filter((e) =>
    matchesScope(e.poolId, e.poolName, e.timestamp)
    && matchesSix(e, e.offBanner),
  );
  const page = paginate(history, "six_star_pulls", matched, offset, limit);
  return {
    ...page,
    items: page.items.map(({ charName, poolId, poolName, poolKind, timestamp, drawCount, offBanner, isNew, multiSixStarCount }) => ({
      charName, poolId, poolName, poolKind, date: formatDateShanghai(timestamp), drawCount, offBanner, isNew, multiSixStarCount,
    })),
  };
}
