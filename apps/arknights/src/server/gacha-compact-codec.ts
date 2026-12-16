import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants, gunzipSync, gzipSync } from "node:zlib";
import {
  groupGachaPools,
  groupGachaSixStarIntervals,
  type GachaRecord,
  type GachaRecordSource,
  type GachaSummaryCache,
  type StoredGachaRecord,
} from "@riic/arknights-domain/gacha-history";
import { analyzeGachaHistory, gachaLuck, gachaPoolKind } from "../gacha-analytics.ts";

export const COMPACT_ENCODING_BROTLI = "compact-v1+br";
export const COMPACT_ENCODING_GZIP = "compact-v1+gzip";
const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;

type CompactPayloadV1 = {
  v: 1;
  cats: string[];
  pools: Array<[poolId: string, poolName: string]>;
  chars: Array<[charId: string, charName: string]>;
  /**
   * [deltaMs, pos, catIdx, poolIdx, charIdx, flags, optional import batch index]
   * flags: bit0=isNew, bit1..3=stars(1..6), bit4..5=sourceCode(0=official, 1=browser, 2=import)
   */
  draws: Array<[number, number, number, number, number, number, number?]>;
  batches?: NonNullable<StoredGachaRecord["importBatch"]>[];
};

const SOURCE_TO_CODE: Record<GachaRecordSource, number> = {
  official: 0,
  browser: 1,
  import: 2,
};

const CODE_TO_SOURCE: Record<number, GachaRecordSource> = {
  0: "official",
  1: "browser",
  2: "import",
};

export function encodeGachaRecords(
  records: readonly StoredGachaRecord[],
  encoding: typeof COMPACT_ENCODING_BROTLI | typeof COMPACT_ENCODING_GZIP = COMPACT_ENCODING_BROTLI,
): { blob: Buffer; encoding: string } {
  const ordered = [...records].sort((a, b) => a.timestamp - b.timestamp || a.pos - b.pos);
  const cats: string[] = [];
  const catIndex = new Map<string, number>();
  const pools: Array<[string, string]> = [];
  const poolIndex = new Map<string, number>();
  const chars: Array<[string, string]> = [];
  const charIndex = new Map<string, number>();

  const internCat = (value: string) => {
    let idx = catIndex.get(value);
    if (idx === undefined) {
      idx = cats.length;
      cats.push(value);
      catIndex.set(value, idx);
    }
    return idx;
  };
  const internPool = (poolId: string, poolName: string) => {
    const key = `${poolId}\u0000${poolName}`;
    let idx = poolIndex.get(key);
    if (idx === undefined) {
      idx = pools.length;
      pools.push([poolId, poolName]);
      poolIndex.set(key, idx);
    }
    return idx;
  };
  const internChar = (charId: string, charName: string) => {
    const key = `${charId}\u0000${charName}`;
    let idx = charIndex.get(key);
    if (idx === undefined) {
      idx = chars.length;
      chars.push([charId, charName]);
      charIndex.set(key, idx);
    }
    return idx;
  };

  const draws: CompactPayloadV1["draws"] = [];
  const batches: NonNullable<CompactPayloadV1["batches"]> = [];
  const batchIndex = new Map<string, number>();
  let prevTs = 0;
  for (let i = 0; i < ordered.length; i += 1) {
    const record = ordered[i];
    const deltaMs = i === 0 ? record.timestamp : record.timestamp - prevTs;
    prevTs = record.timestamp;
    const sourceCode = SOURCE_TO_CODE[record.source] ?? 2;
    const flags = (record.isNew ? 1 : 0) | ((record.stars & 0x7) << 1) | ((sourceCode & 0x3) << 4);
    const draw: CompactPayloadV1["draws"][number] = [
      deltaMs,
      record.pos,
      internCat(record.category),
      internPool(record.poolId, record.poolName),
      internChar(record.charId, record.charName),
      flags,
    ];
    if (record.importBatch) {
      const batch = record.importBatch;
      if (!batchIndex.has(batch.id)) {
        batchIndex.set(batch.id, batches.length);
        batches.push(batch);
      }
      draw.push(batchIndex.get(batch.id)!);
    }
    draws.push(draw);
  }

  const payload: CompactPayloadV1 = { v: 1, cats, pools, chars, draws };
  if (batches.length) payload.batches = batches;
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const blob = encoding === COMPACT_ENCODING_GZIP
    ? gzipSync(raw, { level: 6 })
    : brotliCompressSync(raw, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
      });
  return { blob, encoding };
}

export function decodeGachaRecords(blob: Buffer, encoding: string | null): StoredGachaRecord[] {
  const raw = encoding === COMPACT_ENCODING_GZIP
    ? gunzipSync(blob, { maxOutputLength: MAX_DECOMPRESSED_BYTES })
    : brotliDecompressSync(blob, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  const parsed = JSON.parse(raw.toString("utf8")) as Partial<CompactPayloadV1>;
  if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.cats) || !Array.isArray(parsed.pools)
    || !Array.isArray(parsed.chars) || !Array.isArray(parsed.draws)) {
    throw new Error("紧凑抽卡归档数据已损坏或版本不受支持。");
  }
  const records: StoredGachaRecord[] = [];
  let currentTs = 0;
  for (let i = 0; i < parsed.draws.length; i += 1) {
    const tuple = parsed.draws[i];
    if (!Array.isArray(tuple) || tuple.length < 6) {
      throw new Error("紧凑抽卡归档记录条目损坏。");
    }
    const [deltaMs, pos, catIdx, poolIdx, charIdx, flags, batchIdx] = tuple;
    const importBatch = batchIdx === undefined ? undefined : parsed.batches?.[batchIdx];
    if (batchIdx !== undefined && !importBatch) throw new Error("紧凑抽卡归档批次索引越界。");
    currentTs = i === 0 ? deltaMs : currentTs + deltaMs;
    const category = parsed.cats[catIdx];
    const pool = parsed.pools[poolIdx];
    const char = parsed.chars[charIdx];
    if (category === undefined || !pool || !char) {
      throw new Error("紧凑抽卡归档字典索引越界。");
    }
    const [poolId, poolName] = pool;
    const [charId, charName] = char;
    const isNew = (flags & 1) === 1;
    const stars = (flags >> 1) & 0x7;
    const source = CODE_TO_SOURCE[(flags >> 4) & 0x3] ?? "import";
    records.push({
      id: `${category}:${poolId}:${charId || charName}:${currentTs}:${pos}`,
      category,
      poolId,
      poolName,
      charId,
      charName,
      stars,
      isNew,
      timestamp: currentTs,
      pos,
      source,
      ...(importBatch && { importBatch }),
    });
  }
  return records.sort((a, b) => b.timestamp - a.timestamp || b.pos - a.pos);
}

export function stripRecordSource(records: readonly StoredGachaRecord[]): GachaRecord[] {
  return records.map((record) => ({
    id: record.id,
    category: record.category,
    poolId: record.poolId,
    poolName: record.poolName,
    charId: record.charId,
    charName: record.charName,
    stars: record.stars,
    isNew: record.isNew,
    timestamp: record.timestamp,
    pos: record.pos,
  }));
}

export function buildGachaSummaryCache(records: readonly GachaRecord[], now = Date.now()): GachaSummaryCache {
  const analysis = analyzeGachaHistory(records, now);
  const luck = gachaLuck(analysis.career.sixAverage);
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

  const pools = groupGachaPools([...records]);
  const sixStarEvents: GachaSummaryCache["recentSixStars"] = [];
  for (const pool of pools) {
    const intervals = groupGachaSixStarIntervals(pool.records);
    for (const interval of intervals) {
      if (!interval.sixStar) continue;
      sixStarEvents.push({
        charId: interval.sixStar.charId,
        charName: interval.sixStar.charName,
        poolId: interval.sixStar.poolId,
        poolName: interval.sixStar.poolName,
        poolKind: gachaPoolKind(interval.sixStar.poolId),
        timestamp: interval.sixStar.timestamp,
        drawCount: interval.drawCount,
        offBanner: interval.offBanner,
        isNew: interval.sixStar.isNew,
      });
    }
  }
  sixStarEvents.sort((a, b) => b.timestamp - a.timestamp);

  return {
    schemaVersion: 1,
    computedAt: new Date(now).toISOString(),
    totalDraws: records.length,
    orundumEquivalent: records.length * 600,
    startedAt: analysis.startedAt,
    latestAt,
    starCounts: { six, five, four, three },
    career: {
      draws: analysis.career.draws,
      sixCount: analysis.career.sixCount,
      upCount: analysis.career.upCount,
      offCount: analysis.career.offCount,
      unknownSixCount: analysis.career.unknownSixCount,
      sixAverage: analysis.career.sixAverage,
      upAverage: analysis.career.upAverage,
      offRate: analysis.career.offRate,
      luckScore: luck?.score ?? null,
      luckLabel: luck?.label ?? null,
    },
    kinds: analysis.kinds.map((kind) => ({
      id: kind.id as "limited" | "standard" | "classic" | "other",
      label: kind.label,
      draws: kind.draws,
      sixCount: kind.sixCount,
      upCount: kind.upCount,
      offCount: kind.offCount,
      sixAverage: kind.sixAverage,
      upAverage: kind.upAverage,
      offRate: kind.offRate,
      pity: kind.pity,
      pityAtLeast: kind.pityAtLeast,
    })),
    achievements: analysis.achievements,
    recentSixStars: sixStarEvents.slice(0, 15),
  };
}
