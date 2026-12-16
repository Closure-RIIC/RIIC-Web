import gachaUpJson from "./generated/gacha-up.json" with { type: "json" };
import { parseGachaRecord, type GachaHistory, type GachaRecord } from "./gacha-history.ts";

export type DetectedGachaFormat = "riic-web" | "heybox" | "arkgacha" | "hypergryph-raw";
export type GachaExportFormat = "heybox-compatible" | "riic-web" | "arkgacha";

export type GachaOperatorInfo = {
  charId: string;
  charName: string;
  stars: number;
};

export type GachaOperatorLookup = {
  resolve: (nameOrId: string) => GachaOperatorInfo | null;
};

export type GachaTransferPreview = {
  format: DetectedGachaFormat;
  sourceUid: string | null;
  sourceNickname: string | null;
  recordCount: number;
  earliestTimestamp: number | null;
  latestTimestamp: number | null;
};

export type ParsedGachaImport = {
  format: DetectedGachaFormat;
  sourceUid: string | null;
  sourceNickname: string | null;
  records: GachaRecord[];
  discarded: boolean;
  unknownOperators: string[];
  stats: {
    rawCount: number;
    validCount: number;
    earliestTimestamp: number | null;
    latestTimestamp: number | null;
  };
};

export const MAX_GACHA_IMPORT_RECORDS = 50_000;

type PoolMeta = {
  six: string[];
  five: string[];
  openTime?: number;
  endTime?: number;
  ruleType?: string;
  name?: string;
};

const POOL_META_ENTRIES = Object.entries(gachaUpJson as Record<string, PoolMeta>);

/** Known community/Heybox operator name aliases mapped to official CN canonical names. */
export const GACHA_OPERATOR_ALIASES: Record<string, string> = {
  "麒麟X夜刀": "麒麟R夜刀",
  "火龙S黑角": "火龙S黑角",
  "罗小黑": "罗小黑",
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
  if (!Number.isSafeInteger(ms) || ms < 1_500_000_000_000 || ms > Date.now() + 86_400_000) return null;
  return ms;
}

function inferCategoryFromRuleType(ruleType?: string): string {
  switch (ruleType) {
    case "CLASSIC":
    case "CLASSIC_DOUBLE":
    case "FESCLASSIC":
      return "classic";
    case "LIMITED":
      return "limited";
    case "LINKAGE":
      return "linkage";
    case "NORMAL":
    case "SINGLE":
    case "DOUBLE":
      return "normal";
    default:
      return "import";
  }
}

export function resolvePoolByNameAndTime(poolName: string, timestampMs: number): { poolId: string; poolName: string; category: string; matched: boolean } {
  const tsSec = Math.floor(timestampMs / 1000);
  const trimmed = poolName.trim().slice(0, 120);

  const active = POOL_META_ENTRIES.filter(([, meta]) =>
    meta.openTime !== undefined && meta.endTime !== undefined && meta.openTime <= tsSec && tsSec <= meta.endTime);
  const exact = active.filter(([, meta]) => meta.name === trimmed);
  const rules = Object.hasOwn(GENERIC_POOL_RULE_TYPES, trimmed) ? GENERIC_POOL_RULE_TYPES[trimmed] : undefined;
  const candidates = exact.length || !rules ? exact : active.filter(([, meta]) => rules.includes(meta.ruleType ?? ""));
  if (candidates.length === 1) {
    const [poolId, meta] = candidates[0];
    return { poolId, poolName: trimmed, category: inferCategoryFromRuleType(meta.ruleType), matched: true };
  }

  return { poolId: "", poolName: trimmed || "未知寻访", category: "import", matched: false };
}

function isTimestampBatchMap(obj: Record<string, unknown>): boolean {
  const entries = Object.entries(obj);
  if (!entries.length) return false;
  let checked = 0;
  for (const [key, value] of entries) {
    if (!/^\d{9,13}(?:\.\d+)?$/.test(key.trim())) return false;
    if (!isPlainObject(value) || typeof value.p !== "string" || !Array.isArray(value.c)) return false;
    checked += 1;
    if (checked >= 20) break;
  }
  return checked > 0;
}

export function createOperatorLookup(
  catalog: ReadonlyArray<{ id: string; name: string; rarity: number }>,
  englishNames: Readonly<Record<string, string>> = {},
): GachaOperatorLookup {
  const byName = new Map<string, GachaOperatorInfo>();
  const byId = new Map<string, GachaOperatorInfo>();
  const byEnglishLower = new Map<string, GachaOperatorInfo>();

  for (const op of catalog) {
    const info: GachaOperatorInfo = { charId: op.id, charName: op.name, stars: op.rarity };
    byName.set(op.name, info);
    byId.set(op.id, info);
  }
  for (const [cnName, enName] of Object.entries(englishNames)) {
    const info = byName.get(cnName);
    if (info && enName) byEnglishLower.set(enName.trim().toLowerCase(), info);
  }

  return {
    resolve(raw: string): GachaOperatorInfo | null {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const aliased = GACHA_OPERATOR_ALIASES[trimmed] ?? trimmed;
      return byName.get(aliased) ?? byId.get(aliased) ?? byEnglishLower.get(aliased.toLowerCase()) ?? null;
    },
  };
}

function detectFormat(raw: unknown): {
  format: DetectedGachaFormat;
  sourceUid: string | null;
  sourceNickname: string | null;
  batchMap?: Record<string, unknown>;
  riicRecords?: unknown[];
  rawArray?: unknown[];
} {
  if (Array.isArray(raw)) {
    if (!raw.length) throw new Error("导入数据为空，未包含任何寻访记录。");
    return { format: "hypergryph-raw", sourceUid: null, sourceNickname: null, rawArray: raw };
  }
  if (!isPlainObject(raw)) {
    throw new Error("寻访历史格式无效：根节点必须为 JSON 对象或数组。");
  }

  // Format A: RIIC-Web native format { uid?, nickname?, records: [...] }
  if (Array.isArray(raw.records)) {
    const uid = raw.uid !== undefined && raw.uid !== null && String(raw.uid).trim() ? String(raw.uid).trim() : null;
    const nickname = typeof raw.nickname === "string" && raw.nickname.trim() ? raw.nickname.trim().slice(0, 80) : null;
    return { format: "riic-web", sourceUid: uid, sourceNickname: nickname, riicRecords: raw.records };
  }

  // Format B / C1: Wrapped { info?: { uid?, ... }, data: { "<ts>": { p, c } } }
  if (isPlainObject(raw.data) && isTimestampBatchMap(raw.data)) {
    const info = isPlainObject(raw.info) ? raw.info : null;
    const rawUid = info?.uid ?? raw.uid;
    const uid = rawUid !== undefined && rawUid !== null && String(rawUid).trim() ? String(rawUid).trim() : null;
    const nickname = typeof info?.nickname === "string" ? info.nickname.trim().slice(0, 80)
      : typeof info?.nickName === "string" ? info.nickName.trim().slice(0, 80)
      : null;
    const exportApp = typeof info?.export_app === "string" ? info.export_app.toLowerCase() : "";
    const format: DetectedGachaFormat = exportApp.includes("arkgacha") || exportApp.includes("kwer")
      ? "arkgacha"
      : info ? "heybox" : "arkgacha";
    return { format, sourceUid: uid, sourceNickname: nickname, batchMap: raw.data };
  }

  // Format C2: Bare arkgacha.kwer.top map { "<ts>": { p, c } }
  if (isTimestampBatchMap(raw)) {
    return { format: "arkgacha", sourceUid: null, sourceNickname: null, batchMap: raw };
  }

  throw new Error("无法识别的抽卡记录格式。支持 RIIC-Web 备份、小黑盒导出、arkgacha.kwer.top 导出及官服原始记录 JSON。");
}

/** Lightweight client-safe inspection without importing full operator-catalog.json. */
export function inspectGachaTransferPreview(raw: unknown): GachaTransferPreview {
  const detected = detectFormat(raw);
  let recordCount = 0;
  let earliestTimestamp: number | null = null;
  let latestTimestamp: number | null = null;
  const trackTs = (ms: number | null) => {
    if (ms === null) return;
    if (earliestTimestamp === null || ms < earliestTimestamp) earliestTimestamp = ms;
    if (latestTimestamp === null || ms > latestTimestamp) latestTimestamp = ms;
  };

  if (detected.riicRecords) {
    if (detected.riicRecords.length > MAX_GACHA_IMPORT_RECORDS) {
      throw new Error(`单次导入记录数超过上限（最多 ${MAX_GACHA_IMPORT_RECORDS.toLocaleString()} 条）。`);
    }
    recordCount = detected.riicRecords.length;
    for (const item of detected.riicRecords) {
      if (isPlainObject(item)) trackTs(normalizeTimestampMs(item.timestamp ?? item.gachaTs));
    }
  } else if (detected.rawArray) {
    if (detected.rawArray.length > MAX_GACHA_IMPORT_RECORDS) {
      throw new Error(`单次导入记录数超过上限（最多 ${MAX_GACHA_IMPORT_RECORDS.toLocaleString()} 条）。`);
    }
    recordCount = detected.rawArray.length;
    for (const item of detected.rawArray) {
      if (isPlainObject(item)) trackTs(normalizeTimestampMs(item.gachaTs ?? item.timestamp));
    }
  } else if (detected.batchMap) {
    for (const [tsKey, batch] of Object.entries(detected.batchMap)) {
      if (!isPlainObject(batch) || !Array.isArray(batch.c)) {
        throw new Error("寻访记录格式无效：批次项缺少 c 数组。");
      }
      recordCount += batch.c.length;
      if (recordCount > MAX_GACHA_IMPORT_RECORDS) {
        throw new Error(`单次导入记录数超过上限（最多 ${MAX_GACHA_IMPORT_RECORDS.toLocaleString()} 条）。`);
      }
      trackTs(normalizeTimestampMs(tsKey));
    }
  }

  return {
    format: detected.format,
    sourceUid: detected.sourceUid,
    sourceNickname: detected.sourceNickname,
    recordCount,
    earliestTimestamp,
    latestTimestamp,
  };
}

export function parseGachaTransferPayload(raw: unknown, lookup?: GachaOperatorLookup): ParsedGachaImport {
  const detected = detectFormat(raw);
  let discarded = false;
  const unknownOperators = new Set<string>();
  const deduped = new Map<string, GachaRecord>();
  let rawCount = 0;

  function addRecord(record: GachaRecord) {
    // The ID supplied by a native backup is authoritative, even for newer pools.
    if (!record.poolId) {
      const pool = resolvePoolByNameAndTime(record.poolName, record.timestamp);
      if (!pool.matched) {
        discarded = true;
        return;
      }
      record = { ...record, poolId: pool.poolId, category: pool.category,
        id: `${pool.category}:${pool.poolId}:${record.charId || record.charName}:${record.timestamp}:${record.pos}` };
    }
    deduped.set(`${record.category}:${record.timestamp}:${record.pos}`, record);
  }

  if (detected.riicRecords) {
    if (detected.riicRecords.length > MAX_GACHA_IMPORT_RECORDS) {
      throw new Error(`寻访记录数量过多（最多支持 ${MAX_GACHA_IMPORT_RECORDS.toLocaleString()} 条）。`);
    }
    rawCount = detected.riicRecords.length;
    for (const item of detected.riicRecords) {
      if (!isPlainObject(item)) throw new Error("寻访记录格式无效。");
      if (typeof item.category !== "string" || !/^[a-zA-Z0-9_-]{1,99}$/.test(item.category)
        || !["poolId", "poolName", "charId", "charName"].every((k) => typeof item[k] === "string" && (item[k] as string).length <= 120)
        || typeof item.timestamp !== "number" || typeof item.pos !== "number"
        || typeof item.stars !== "number" || typeof item.isNew !== "boolean") {
        throw new Error("RIIC-Web 寻访记录字段格式无效。");
      }
      const parsed = parseGachaRecord({ ...item, gachaTs: item.timestamp, rarity: item.stars - 1 }, item.category);
      if (!parsed) throw new Error("寻访记录包含无效抽数、星级或时间戳。");
      addRecord(parsed);
    }
  } else if (detected.rawArray) {
    if (detected.rawArray.length > MAX_GACHA_IMPORT_RECORDS) {
      throw new Error(`寻访记录数量过多（最多支持 ${MAX_GACHA_IMPORT_RECORDS.toLocaleString()} 条）。`);
    }
    rawCount = detected.rawArray.length;
    for (const item of detected.rawArray) {
      if (!isPlainObject(item)) throw new Error("官服寻访记录格式无效。");
      const category = typeof item.category === "string" && /^[a-zA-Z0-9_-]{1,99}$/.test(item.category)
        ? item.category
        : inferCategoryFromRuleType(
            (gachaUpJson as Record<string, PoolMeta>)[String(item.poolId ?? "")]?.ruleType,
          );
      const parsed = parseGachaRecord(item, category);
      if (!parsed) throw new Error("官服寻访记录包含无效抽数、星级或时间戳。");
      addRecord(parsed);
    }
  } else if (detected.batchMap) {
    for (const [tsKey, batch] of Object.entries(detected.batchMap)) {
      const timestamp = normalizeTimestampMs(tsKey);
      if (timestamp === null) throw new Error(`寻访记录包含无效时间戳：${tsKey}`);
      if (!isPlainObject(batch) || typeof batch.p !== "string" || !Array.isArray(batch.c) || batch.c.length === 0 || batch.c.length > 10) {
        throw new Error(`时间戳 ${tsKey} 对应的卡池批次格式无效。`);
      }
      rawCount += batch.c.length;
      if (rawCount > MAX_GACHA_IMPORT_RECORDS) {
        throw new Error(`寻访记录数量过多（最多支持 ${MAX_GACHA_IMPORT_RECORDS.toLocaleString()} 条）。`);
      }
      const resolvedPool = resolvePoolByNameAndTime(batch.p, timestamp);
      if (!resolvedPool.matched) {
        discarded = true;
        continue;
      }

      for (let pos = 0; pos < batch.c.length; pos += 1) {
        const entry = batch.c[pos];
        if (!Array.isArray(entry) || entry.length < 2 || typeof entry[0] !== "string") {
          throw new Error(`时间戳 ${tsKey} 第 ${pos + 1} 抽格式无效。`);
        }
        const rawCharName = entry[0].trim();
        const rawRank = Number(entry[1]);
        const isNew = Boolean(entry[2]);
        if (!rawCharName || !Number.isInteger(rawRank) || rawRank < 0 || rawRank > 6) {
          throw new Error(`时间戳 ${tsKey} 第 ${pos + 1} 抽包含无效干员或星级。`);
        }

        let charId = "";
        let charName = GACHA_OPERATOR_ALIASES[rawCharName] ?? rawCharName;
        let stars: number;
        if (lookup) {
          const found = lookup.resolve(rawCharName);
          if (!found) {
            unknownOperators.add(rawCharName);
            continue;
          }
          charId = found.charId;
          charName = found.charName;
          // Validate rank against official rarity (accepts both 0-indexed 0..5 and 1-indexed 1..6).
          if (rawRank !== found.stars && rawRank !== found.stars - 1) {
            throw new Error(`干员「${charName}」星级异常（文件中为 ${rawRank}，官方为 ${found.stars} 星）。`);
          }
          stars = found.stars;
        } else {
          // Without lookup, assume 0-indexed when <= 5 and 1-indexed when 6.
          stars = rawRank === 6 ? 6 : rawRank + 1;
        }

        const record: GachaRecord = {
          id: `${resolvedPool.category}:${resolvedPool.poolId}:${charId || charName}:${timestamp}:${pos}`,
          category: resolvedPool.category,
          poolId: resolvedPool.poolId,
          poolName: resolvedPool.poolName,
          charId,
          charName,
          stars,
          isNew,
          timestamp,
          pos,
        };
        addRecord(record);
      }
    }
  }

  const records = [...deduped.values()].sort((a, b) => b.timestamp - a.timestamp || b.pos - a.pos);
  const earliestTimestamp = records.length ? records[records.length - 1].timestamp : null;
  const latestTimestamp = records.length ? records[0].timestamp : null;

  return {
    format: detected.format,
    sourceUid: detected.sourceUid,
    sourceNickname: detected.sourceNickname,
    records,
    discarded,
    unknownOperators: [...unknownOperators].sort((a, b) => a.localeCompare(b, "zh-CN")),
    stats: {
      rawCount,
      validCount: records.length,
      earliestTimestamp,
      latestTimestamp,
    },
  };
}

function formatFilenameDate(sec: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(sec * 1000).replaceAll("-", "");
}

export class ArkGachaPoolConflict extends Error {}

export function exportGachaHistory(
  history: GachaHistory,
  format: GachaExportFormat,
  nowSec = Math.floor(Date.now() / 1000),
): { filename: string; mimeType: "application/json"; content: string } {
  const dateTag = formatFilenameDate(nowSec);

  if (format === "riic-web") {
    const payload = {
      schemaVersion: 1,
      exportApp: "RIIC-Web",
      exportedAt: new Date(nowSec * 1000).toISOString(),
      uid: history.uid,
      nickname: history.nickname,
      fetchedAt: history.fetchedAt,
      warnings: history.warnings,
      records: history.records,
    };
    return {
      filename: `arknights-gacha-riic-${history.uid}-${dateTag}.json`,
      mimeType: "application/json",
      content: JSON.stringify(payload, null, 2),
    };
  }

  const ordered = [...history.records].sort((a, b) => a.timestamp - b.timestamp || a.pos - b.pos);
  if (format === "arkgacha") {
    const data: Record<string, { p: string; c: Array<[string, number, 0 | 1]> }> = {};
    let batchPool: GachaRecord | undefined;
    for (const record of ordered) {
      const key = String(record.timestamp / 1000);
      if (batchPool?.timestamp !== record.timestamp) {
        batchPool = record;
        data[key] = { p: record.poolName, c: [] };
      } else if (record.category !== batchPool.category || record.poolId !== batchPool.poolId
        || (!record.poolId && record.poolName !== batchPool.poolName)) {
        throw new ArkGachaPoolConflict("同一时间有不同卡池的寻访记录，无法导出为 ArkGacha 格式。请使用 RIIC-Web 备份。");
      }
      data[key].c.push([record.charName, record.stars - 1, record.isNew ? 1 : 0]);
    }
    return {
      filename: `arknights-gacha-arkgacha-${history.uid}-${dateTag}.json`,
      mimeType: "application/json",
      content: JSON.stringify(data, null, 2),
    };
  }

  // heybox-compatible format (compatible with Heybox, nonebot-plugin-skland, and arkgacha.kwer.top)
  const grouped = new Map<string, { tsSec: number; poolName: string; chars: Array<[string, number, boolean]> }>();
  for (const record of ordered) {
    const tsSec = Math.floor(record.timestamp / 1000);
    const key = `${tsSec}\u0000${record.poolName}`;
    let group = grouped.get(key);
    if (!group) {
      group = { tsSec, poolName: record.poolName, chars: [] };
      grouped.set(key, group);
    }
    group.chars.push([record.charName, Math.max(0, Math.min(5, record.stars - 1)), Boolean(record.isNew)]);
  }

  const data: Record<string, { p: string; c: Array<[string, number, boolean]> }> = {};
  for (const group of grouped.values()) {
    let keySec = group.tsSec;
    while (Object.prototype.hasOwnProperty.call(data, String(keySec))) {
      keySec += 1;
    }
    data[String(keySec)] = { p: group.poolName, c: group.chars };
  }

  const payload = {
    info: {
      uid: history.uid,
      lang: "zh-cn",
      export_time: nowSec,
      export_app: "RIIC-Web",
      export_app_version: "1.0",
    },
    data,
  };

  return {
    filename: `arknights-gacha-heybox-${history.uid}-${dateTag}.json`,
    mimeType: "application/json",
    content: JSON.stringify(payload, null, 2),
  };
}
