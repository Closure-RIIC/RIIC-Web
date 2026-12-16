import gachaUpJson from "./generated/gacha-up.json" with { type: "json" };
import { parseGachaRecord, type GachaHistory, type GachaRecord } from "./gacha-history.ts";

export type DetectedGachaFormat = "riic-web" | "heybox" | "arkgacha" | "hypergryph-raw";
export type GachaOperatorInfo = { charId: string; charName: string; stars: number };
export type GachaOperatorLookup = { resolve: (nameOrId: string) => GachaOperatorInfo | null };

export const MAX_GACHA_IMPORT_RECORDS = 50_000;

type PoolMeta = { six: string[]; five: string[]; openTime?: number; endTime?: number; ruleType?: string; name?: string };
const POOL_META = gachaUpJson as Record<string, PoolMeta>;
const POOL_META_ENTRIES = Object.entries(POOL_META);
const CATEGORY_RE = /^[a-zA-Z0-9_-]{1,99}$/;

/** Known community/Heybox operator name aliases mapped to official CN canonical names. */
export const GACHA_OPERATOR_ALIASES: Record<string, string> = {
  "麒麟X夜刀": "麒麟R夜刀",
  "阿米娅(近卫)": "阿米娅",
  "阿米娅(医疗)": "阿米娅",
};

const GENERIC_POOL_RULE_TYPES: Record<string, readonly string[]> = {
  "中坚寻访": ["CLASSIC", "CLASSIC_DOUBLE", "FESCLASSIC"],
  "中坚甄选": ["FESCLASSIC", "CLASSIC_DOUBLE"],
  "标准寻访": ["NORMAL", "SINGLE", "DOUBLE"],
  "常驻标准寻访": ["NORMAL", "SINGLE", "DOUBLE"],
  "联合行动": ["NORMAL", "SINGLE", "DOUBLE"],
  "【联合行动】特选干员定向寻访": ["NORMAL", "SINGLE", "DOUBLE"],
  "前路回响": ["NORMAL", "SINGLE", "DOUBLE"],
  "进攻-防守-战术交汇": ["LINKAGE"],
};

const RULE_TYPE_CATEGORY: Record<string, string> = {
  CLASSIC: "classic", CLASSIC_DOUBLE: "classic", FESCLASSIC: "classic",
  LIMITED: "limited", LINKAGE: "linkage",
  NORMAL: "normal", SINGLE: "normal", DOUBLE: "normal",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeTimestampMs(raw: unknown): number | null {
  const num = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+(?:\.\d+)?$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(num) || num <= 0) return null;
  let ms = Math.trunc(num);
  if (num < 1_000_000_000_000) {
    const scaled = num * 1000;
    const nearest = Math.round(scaled);
    // Multiplying decimal seconds can leave an integer millisecond just below its exact value.
    ms = Math.abs(scaled - nearest) <= scaled * Number.EPSILON ? nearest : Math.trunc(scaled);
  }
  return Number.isSafeInteger(ms) && ms >= 1_500_000_000_000 && ms <= Date.now() + 86_400_000 ? ms : null;
}

function inferCategory(ruleType?: string): string {
  return (ruleType && RULE_TYPE_CATEGORY[ruleType]) || "import";
}

function assertRecordLimit(count: number) {
  if (count > MAX_GACHA_IMPORT_RECORDS) {
    throw new Error(`单次导入记录数超过上限（最多 ${MAX_GACHA_IMPORT_RECORDS.toLocaleString()} 条）。`);
  }
}

export function resolvePoolByNameAndTime(poolName: string, timestampMs: number) {
  const tsSec = Math.floor(timestampMs / 1000);
  const trimmed = poolName.trim().slice(0, 120);
  const active = POOL_META_ENTRIES.filter(([, meta]) =>
    meta.openTime !== undefined && meta.endTime !== undefined && meta.openTime <= tsSec && tsSec <= meta.endTime);
  const exact = active.filter(([, meta]) => meta.name === trimmed);
  const rules = Object.hasOwn(GENERIC_POOL_RULE_TYPES, trimmed) ? GENERIC_POOL_RULE_TYPES[trimmed] : undefined;
  const candidates = exact.length || !rules ? exact : active.filter(([, meta]) => rules.includes(meta.ruleType ?? ""));
  if (candidates.length === 1) {
    const [poolId, meta] = candidates[0];
    return { poolId, poolName: trimmed, category: inferCategory(meta.ruleType), matched: true };
  }
  return { poolId: "", poolName: trimmed || "未知寻访", category: "import", matched: false };
}

function isTimestampBatchMap(obj: Record<string, unknown>): boolean {
  const entries = Object.entries(obj);
  if (!entries.length) return false;
  for (let i = 0; i < Math.min(entries.length, 20); i += 1) {
    const [key, value] = entries[i];
    if (!/^\d{9,13}(?:\.\d+)?$/.test(key.trim()) || !isPlainObject(value)
      || typeof value.p !== "string" || !Array.isArray(value.c)) return false;
  }
  return true;
}

export function createOperatorLookup(
  catalog: ReadonlyArray<{ id: string; name: string; rarity: number }>,
  englishNames: Readonly<Record<string, string>> = {},
): GachaOperatorLookup {
  const index = new Map<string, GachaOperatorInfo>();
  for (const op of catalog) {
    const info: GachaOperatorInfo = { charId: op.id, charName: op.name, stars: op.rarity };
    index.set(op.name, info);
    index.set(op.id, info);
  }
  for (const [cnName, enName] of Object.entries(englishNames)) {
    const info = index.get(cnName);
    if (info && enName) index.set(enName.trim().toLowerCase(), info);
  }
  return {
    resolve(raw: string) {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const aliased = GACHA_OPERATOR_ALIASES[trimmed] ?? trimmed;
      return index.get(aliased) ?? index.get(aliased.toLowerCase()) ?? null;
    },
  };
}

type DetectedPayload =
  | { format: "riic-web" | "hypergryph-raw"; sourceUid: string | null; items: unknown[] }
  | { format: "heybox" | "arkgacha"; sourceUid: string | null; batchMap: Record<string, unknown> };

function detectFormat(raw: unknown): DetectedPayload {
  if (Array.isArray(raw)) {
    if (!raw.length) throw new Error("导入数据为空，未包含任何寻访记录。");
    return { format: "hypergryph-raw", sourceUid: null, items: raw };
  }
  if (!isPlainObject(raw)) throw new Error("寻访历史格式无效：根节点必须为 JSON 对象或数组。");

  const readUid = (val: unknown) => val !== undefined && val !== null && String(val).trim() ? String(val).trim() : null;
  if (Array.isArray(raw.records)) {
    return { format: "riic-web", sourceUid: readUid(raw.uid), items: raw.records };
  }
  if (isPlainObject(raw.data) && isTimestampBatchMap(raw.data)) {
    const info = isPlainObject(raw.info) ? raw.info : null;
    const app = typeof info?.export_app === "string" ? info.export_app.toLowerCase() : "";
    const format = app.includes("arkgacha") || app.includes("kwer") || !info ? "arkgacha" : "heybox";
    return { format, sourceUid: readUid(info?.uid ?? raw.uid), batchMap: raw.data };
  }
  if (isTimestampBatchMap(raw)) {
    return { format: "arkgacha", sourceUid: null, batchMap: raw };
  }
  throw new Error("无法识别的抽卡记录格式。支持 ArkGacha 导出、RIIC-Web 备份、小黑盒导出及官服原始记录 JSON。");
}

/** Lightweight client-safe inspection without importing full operator-catalog.json. */
export function inspectGachaTransferPreview(raw: unknown) {
  const detected = detectFormat(raw);
  let recordCount = 0;
  let earliestTimestamp: number | null = null;
  let latestTimestamp: number | null = null;
  const track = (ms: number | null) => {
    if (ms === null) return;
    earliestTimestamp = earliestTimestamp === null ? ms : Math.min(earliestTimestamp, ms);
    latestTimestamp = latestTimestamp === null ? ms : Math.max(latestTimestamp, ms);
  };

  if ("items" in detected) {
    assertRecordLimit(detected.items.length);
    recordCount = detected.items.length;
    for (const item of detected.items) {
      if (isPlainObject(item)) track(normalizeTimestampMs(item.timestamp ?? item.gachaTs));
    }
  } else {
    for (const [tsKey, batch] of Object.entries(detected.batchMap)) {
      if (!isPlainObject(batch) || !Array.isArray(batch.c)) throw new Error("寻访记录格式无效：批次项缺少 c 数组。");
      recordCount += batch.c.length;
      assertRecordLimit(recordCount);
      track(normalizeTimestampMs(tsKey));
    }
  }

  return { format: detected.format, sourceUid: detected.sourceUid, recordCount, earliestTimestamp, latestTimestamp };
}
export type GachaTransferPreview = ReturnType<typeof inspectGachaTransferPreview>;

function resolveBatchPool(batch: Record<string, unknown>, timestamp: number) {
  const rawName = (batch.p as string).trim().slice(0, 120);
  const rawPoolId = typeof batch.pi === "string" ? batch.pi.trim().slice(0, 120) : "";
  if (rawPoolId) {
    const rawCat = typeof batch.ci === "string" && CATEGORY_RE.test(batch.ci) ? batch.ci : null;
    const meta = POOL_META[rawPoolId];
    return {
      poolId: rawPoolId,
      poolName: rawName || meta?.name || "未知寻访",
      category: rawCat ?? inferCategory(meta?.ruleType),
      matched: true,
    };
  }
  return resolvePoolByNameAndTime(rawName, timestamp);
}

export function parseGachaTransferPayload(raw: unknown, lookup?: GachaOperatorLookup) {
  const detected = detectFormat(raw);
  let discarded = false;
  const unknownOperators = new Set<string>();
  const deduped = new Map<string, GachaRecord>();
  let rawCount = 0;

  const addRecord = (record: GachaRecord) => {
    if (!record.poolId) {
      const pool = resolvePoolByNameAndTime(record.poolName, record.timestamp);
      if (!pool.matched) { discarded = true; return; }
      record = {
        ...record, poolId: pool.poolId, category: pool.category,
        id: `${pool.category}:${pool.poolId}:${record.charId || record.charName}:${record.timestamp}:${record.pos}`,
      };
    }
    deduped.set(`${record.category}:${record.timestamp}:${record.pos}`, record);
  };

  if ("items" in detected) {
    assertRecordLimit(detected.items.length);
    rawCount = detected.items.length;
    const isRiic = detected.format === "riic-web";
    for (const item of detected.items) {
      if (!isPlainObject(item)) throw new Error("寻访记录格式无效。");
      if (isRiic && (typeof item.category !== "string" || !CATEGORY_RE.test(item.category)
        || !["poolId", "poolName", "charId", "charName"].every((k) => typeof item[k] === "string" && (item[k] as string).length <= 120)
        || typeof item.timestamp !== "number" || typeof item.pos !== "number"
        || typeof item.stars !== "number" || typeof item.isNew !== "boolean")) {
        throw new Error("RIIC-Web 寻访记录字段格式无效。");
      }
      const category = typeof item.category === "string" && CATEGORY_RE.test(item.category)
        ? item.category
        : inferCategory(POOL_META[String(item.poolId ?? "")]?.ruleType);
      const parsed = parseGachaRecord(isRiic ? { ...item, gachaTs: item.timestamp, rarity: Number(item.stars) - 1 } : item, category);
      if (!parsed) throw new Error("寻访记录包含无效抽数、星级或时间戳。");
      addRecord(parsed);
    }
  } else {
    for (const [tsKey, batch] of Object.entries(detected.batchMap)) {
      const timestamp = normalizeTimestampMs(tsKey);
      if (timestamp === null) throw new Error(`寻访记录包含无效时间戳：${tsKey}`);
      if (!isPlainObject(batch) || typeof batch.p !== "string" || !Array.isArray(batch.c) || !batch.c.length || batch.c.length > 10) {
        throw new Error(`时间戳 ${tsKey} 对应的卡池批次格式无效。`);
      }
      rawCount += batch.c.length;
      assertRecordLimit(rawCount);
      const pool = resolveBatchPool(batch, timestamp);
      if (!pool.matched) { discarded = true; continue; }

      for (let pos = 0; pos < batch.c.length; pos += 1) {
        const entry = batch.c[pos];
        if (!Array.isArray(entry) || entry.length < 2 || typeof entry[0] !== "string") {
          throw new Error(`时间戳 ${tsKey} 第 ${pos + 1} 抽格式无效。`);
        }
        const rawCharName = entry[0].trim();
        const rawRank = Number(entry[1]);
        if (!rawCharName || !Number.isInteger(rawRank) || rawRank < 0 || rawRank > 6) {
          throw new Error(`时间戳 ${tsKey} 第 ${pos + 1} 抽包含无效干员或星级。`);
        }
        let charId = "";
        let charName = GACHA_OPERATOR_ALIASES[rawCharName] ?? rawCharName;
        let stars: number;
        if (lookup) {
          const found = lookup.resolve(rawCharName);
          if (!found) { unknownOperators.add(rawCharName); continue; }
          if (rawRank !== found.stars && rawRank !== found.stars - 1) {
            throw new Error(`干员「${found.charName}」星级异常（文件中为 ${rawRank}，官方为 ${found.stars} 星）。`);
          }
          ({ charId, charName, stars } = found);
        } else {
          stars = rawRank === 6 ? 6 : rawRank + 1;
        }
        addRecord({
          id: `${pool.category}:${pool.poolId}:${charId || charName}:${timestamp}:${pos}`,
          category: pool.category, poolId: pool.poolId, poolName: pool.poolName,
          charId, charName, stars, isNew: Boolean(entry[2]), timestamp, pos,
        });
      }
    }
  }

  const records = [...deduped.values()].sort((a, b) => b.timestamp - a.timestamp || b.pos - a.pos);
  return {
    format: detected.format,
    sourceUid: detected.sourceUid,
    records,
    discarded,
    unknownOperators: [...unknownOperators].sort((a, b) => a.localeCompare(b, "zh-CN")),
    stats: {
      rawCount,
      validCount: records.length,
      earliestTimestamp: records.length ? records[records.length - 1].timestamp : null,
      latestTimestamp: records.length ? records[0].timestamp : null,
    },
  };
}

export class ArkGachaPoolConflict extends Error {}

type ArkGachaBatch = {
  p: string;
  pi?: string;
  ci?: string;
  c: Array<[string, number, 0 | 1]>;
};

export function exportGachaHistory(
  history: GachaHistory,
  nowSec = Math.floor(Date.now() / 1000),
): { filename: string; mimeType: "application/json"; content: string } {
  const dateTag = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(nowSec * 1000).replaceAll("-", "");

  const ordered = [...history.records].sort((a, b) => a.timestamp - b.timestamp || a.pos - b.pos);
  const data: Record<string, ArkGachaBatch> = {};
  let batchPool: GachaRecord | undefined;
  for (const record of ordered) {
    const key = String(record.timestamp / 1000);
    if (batchPool?.timestamp !== record.timestamp) {
      batchPool = record;
      data[key] = {
        p: record.poolName,
        ...(record.poolId && { pi: record.poolId }),
        ...(record.category && { ci: record.category }),
        c: [],
      };
    } else if (record.category !== batchPool.category || record.poolId !== batchPool.poolId
      || (!record.poolId && record.poolName !== batchPool.poolName)) {
      throw new ArkGachaPoolConflict("同一毫秒内存在不同卡池的寻访记录，无法导出。");
    }
    data[key].c.push([record.charName, record.stars - 1, record.isNew ? 1 : 0]);
  }
  return {
    filename: `arknights-gacha-${history.uid}-${dateTag}.json`,
    mimeType: "application/json",
    content: JSON.stringify(data, null, 2),
  };
}
