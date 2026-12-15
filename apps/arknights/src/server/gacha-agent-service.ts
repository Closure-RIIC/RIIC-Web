import {
  groupGachaPools,
  groupGachaSixStarIntervals,
  type GachaHistory,
  type GachaRecord,
  type GachaSummaryCache,
} from "@riic/arknights-domain/gacha-history";
import {
  analyzeGachaHistory,
  gachaLuck,
  gachaPoolKind,
  gachaStatistics,
  type GachaPoolKind,
} from "../gacha-analytics.ts";

export type AgentGachaTimeRange = "all" | "30d" | "90d" | "180d" | "365d";

export type AgentGachaArchiveRef = {
  uid: string;
  nickname: string;
};

export type AgentGachaNoArchiveResponse = {
  hasArchive: false;
  message: string;
  availableArchives: AgentGachaArchiveRef[];
};

export type AgentGachaSummaryResponse =
  | AgentGachaNoArchiveResponse
  | {
      hasArchive: true;
      uid: string;
      nickname: string;
      timeRange: AgentGachaTimeRange;
      fetchedAt: string;
      availableArchives: AgentGachaArchiveRef[];
      overview: {
        totalDraws: number;
        orundumEquivalent: number;
        startedAt: string | null;
        latestAt: string | null;
        starCounts: { six: number; five: number; four: number; three: number };
        career: {
          sixAverage: number | null;
          upAverage: number | null;
          offRate: number | null;
          luckScore: number | null;
          luckLabel: string | null;
        };
        current: {
          draws: number;
          sixAverage: number | null;
          luckScore: number | null;
          luckLabel: string | null;
        };
      };
      byKind: Array<{
        id: "limited" | "standard" | "classic" | "other";
        label: string;
        draws: number;
        sixCount: number;
        upCount: number;
        offCount: number;
        unknownSixCount: number;
        sixAverage: number | null;
        upAverage: number | null;
        offRate: number | null;
      }>;
      pityTracks: Array<{
        id: string;
        label: string;
        count: number | null;
        atLeast: boolean;
        probability: number | null;
        note: string;
      }>;
      achievements: {
        multiSix: Array<{ countInTenPull: number; occurrences: number }>;
        longestUpStreak: number;
        fullSparks: number;
      };
      recentSixStars: Array<{
        charName: string;
        poolName: string;
        poolKind: GachaPoolKind;
        date: string;
        drawCount: number;
        offBanner: boolean;
        isNew: boolean;
      }>;
      warnings: string[];
    };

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

export type AgentGachaQueryResponse =
  | AgentGachaNoArchiveResponse
  | {
      hasArchive: true;
      uid: string;
      nickname: string;
      groupBy: "six_star_pulls";
      totalMatched: number;
      returnedCount: number;
      nextOffset: number | null;
      items: Array<{
        charName: string;
        poolId: string;
        poolName: string;
        poolKind: GachaPoolKind;
        date: string;
        drawCount: number;
        offBanner: boolean;
        isNew: boolean;
        multiSixStarCount: number;
      }>;
    }
  | {
      hasArchive: true;
      uid: string;
      nickname: string;
      groupBy: "pool";
      totalMatched: number;
      returnedCount: number;
      nextOffset: number | null;
      items: Array<{
        poolId: string;
        poolName: string;
        poolKind: GachaPoolKind;
        period: string | null;
        draws: number;
        sixCount: number;
        upCount: number;
        offCount: number;
        sixAverage: number | null;
        upAverage: number | null;
        sixStarNames: string[];
      }>;
    };

const TIME_RANGE_DAYS: Record<Exclude<AgentGachaTimeRange, "all">, number> = {
  "30d": 30,
  "90d": 90,
  "180d": 180,
  "365d": 365,
};

function formatDateShanghai(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(ms);
}

function parseShanghaiDateBoundary(dateStr: string, endOfDay: boolean): number {
  const iso = `${dateStr}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}+08:00`;
  return Date.parse(iso);
}

function roundOrNull(value: number | null, digits = 2): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function computeAgentGachaSummaryFromHistory(
  history: GachaHistory,
  options: {
    timeRange?: AgentGachaTimeRange;
    availableArchives?: AgentGachaArchiveRef[];
    summaryCache?: GachaSummaryCache | null;
    now?: number;
  } = {},
): AgentGachaSummaryResponse {
  const now = options.now ?? Date.now();
  const timeRange = options.timeRange ?? "all";
  const availableArchives = options.availableArchives ?? [{ uid: history.uid, nickname: history.nickname }];

  let records = history.records;
  if (timeRange !== "all") {
    const cutoff = now - TIME_RANGE_DAYS[timeRange] * 86_400_000;
    records = records.filter((record) => record.timestamp >= cutoff);
  }

  const analysis = analyzeGachaHistory(records, now);
  const careerLuck = gachaLuck(analysis.career.sixAverage);
  const currentLuck = gachaLuck(analysis.current.sixAverage);

  let six = 0;
  let five = 0;
  let four = 0;
  let three = 0;
  let latestAt: number | null = null;
  for (const record of records) {
    if (record.stars === 6) six += 1;
    else if (record.stars === 5) five += 1;
    else if (record.stars === 4) four += 1;
    else if (record.stars === 3) three += 1;
    if (latestAt === null || record.timestamp > latestAt) latestAt = record.timestamp;
  }

  let recentSixStars: Array<{
    charName: string;
    poolName: string;
    poolKind: GachaPoolKind;
    date: string;
    drawCount: number;
    offBanner: boolean;
    isNew: boolean;
  }>;

  if (timeRange === "all" && options.summaryCache?.recentSixStars) {
    recentSixStars = options.summaryCache.recentSixStars.slice(0, 10).map((item) => ({
      charName: item.charName,
      poolName: item.poolName,
      poolKind: item.poolKind,
      date: formatDateShanghai(item.timestamp),
      drawCount: item.drawCount,
      offBanner: item.offBanner,
      isNew: item.isNew,
    }));
  } else {
    const events: Array<{
      charName: string;
      poolName: string;
      poolKind: GachaPoolKind;
      timestamp: number;
      drawCount: number;
      offBanner: boolean;
      isNew: boolean;
    }> = [];
    for (const pool of groupGachaPools([...records])) {
      for (const interval of groupGachaSixStarIntervals(pool.records)) {
        if (!interval.sixStar) continue;
        events.push({
          charName: interval.sixStar.charName,
          poolName: interval.sixStar.poolName,
          poolKind: gachaPoolKind(interval.sixStar.poolId),
          timestamp: interval.sixStar.timestamp,
          drawCount: interval.drawCount,
          offBanner: interval.offBanner,
          isNew: interval.sixStar.isNew,
        });
      }
    }
    events.sort((a, b) => b.timestamp - a.timestamp);
    recentSixStars = events.slice(0, 10).map(({ timestamp, ...rest }) => ({
      ...rest,
      date: formatDateShanghai(timestamp),
    }));
  }

  return {
    hasArchive: true,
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
      starCounts: { six, five, four, three },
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
    byKind: analysis.kinds.map((kind) => ({
      id: kind.id as "limited" | "standard" | "classic" | "other",
      label: kind.label,
      draws: kind.draws,
      sixCount: kind.sixCount,
      upCount: kind.upCount,
      offCount: kind.offCount,
      unknownSixCount: kind.unknownSixCount,
      sixAverage: roundOrNull(kind.sixAverage),
      upAverage: roundOrNull(kind.upAverage),
      offRate: roundOrNull(kind.offRate, 4),
    })),
    pityTracks: analysis.pityTracks,
    achievements: {
      multiSix: analysis.achievements.multiSix.map(([countInTenPull, occurrences]) => ({ countInTenPull, occurrences })),
      longestUpStreak: analysis.achievements.longestUpStreak,
      fullSparks: analysis.achievements.fullSparks,
    },
    recentSixStars,
    warnings: history.warnings,
  };
}

export function queryAgentGachaRecordsFromHistory(
  history: GachaHistory,
  input: AgentGachaQueryInput = {},
): AgentGachaQueryResponse {
  const groupBy = input.groupBy ?? "six_star_pulls";
  const limit = Math.max(1, Math.min(50, input.limit ?? 20));
  const offset = Math.max(0, input.offset ?? 0);
  const fromMs = input.fromDate ? parseShanghaiDateBoundary(input.fromDate, false) : null;
  const toMs = input.toDate ? parseShanghaiDateBoundary(input.toDate, true) : null;
  const poolNeedle = input.poolQuery?.trim().toLowerCase() ?? null;
  const opNeedle = input.operatorName?.trim().toLowerCase() ?? null;

  const matchesPool = (record: GachaRecord): boolean => {
    const kind = gachaPoolKind(record.poolId);
    if (input.poolKind) {
      if (input.poolKind === "limited") {
        if (kind !== "limited" && kind !== "linkage") return false;
      } else if (kind !== input.poolKind) {
        return false;
      }
    }
    if (poolNeedle && !record.poolName.toLowerCase().includes(poolNeedle) && !record.poolId.toLowerCase().includes(poolNeedle)) {
      return false;
    }
    return true;
  };

  if (groupBy === "pool") {
    const filteredRecords = history.records.filter((record) => {
      if (!matchesPool(record)) return false;
      if (fromMs !== null && record.timestamp < fromMs) return false;
      if (toMs !== null && record.timestamp > toMs) return false;
      return true;
    });
    const pools = groupGachaPools(filteredRecords)
      .map((pool) => {
        const stats = gachaStatistics(pool.records);
        const sixStarNames = pool.records
          .filter((record) => record.stars === 6)
          .map((record) => record.charName);
        return {
          poolId: pool.records[0]?.poolId ?? "",
          poolName: pool.name,
          poolKind: gachaPoolKind(pool.records[0]?.poolId ?? ""),
          period: pool.period,
          draws: stats.draws,
          sixCount: stats.sixCount,
          upCount: stats.upCount,
          offCount: stats.offCount,
          sixAverage: roundOrNull(stats.sixAverage),
          upAverage: roundOrNull(stats.upAverage),
          sixStarNames,
        };
      })
      .filter((item) => {
        if (opNeedle && !item.sixStarNames.some((name) => name.toLowerCase().includes(opNeedle))) return false;
        if (input.onlyOffBanner && item.offCount === 0) return false;
        return true;
      });

    const page = pools.slice(offset, offset + limit);
    return {
      hasArchive: true,
      uid: history.uid,
      nickname: history.nickname,
      groupBy: "pool",
      totalMatched: pools.length,
      returnedCount: page.length,
      nextOffset: offset + page.length < pools.length ? offset + page.length : null,
      items: page,
    };
  }

  // Compute intervals per pool FIRST so drawCount reflects true pool-level pull distance.
  const allPools = groupGachaPools([...history.records]);
  const events: Array<{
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

  for (const pool of allPools) {
    for (const interval of groupGachaSixStarIntervals(pool.records)) {
      const six = interval.sixStar;
      if (!six) continue;
      if (!matchesPool(six)) continue;
      if (fromMs !== null && six.timestamp < fromMs) continue;
      if (toMs !== null && six.timestamp > toMs) continue;
      if (opNeedle && !six.charName.toLowerCase().includes(opNeedle) && !six.charId.toLowerCase().includes(opNeedle)) continue;
      if (input.onlyOffBanner && !interval.offBanner) continue;
      events.push({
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

  events.sort((a, b) => b.timestamp - a.timestamp);
  const page = events.slice(offset, offset + limit).map(({ timestamp, ...rest }) => ({
    ...rest,
    date: formatDateShanghai(timestamp),
  }));

  return {
    hasArchive: true,
    uid: history.uid,
    nickname: history.nickname,
    groupBy: "six_star_pulls",
    totalMatched: events.length,
    returnedCount: page.length,
    nextOffset: offset + page.length < events.length ? offset + page.length : null,
    items: page,
  };
}
