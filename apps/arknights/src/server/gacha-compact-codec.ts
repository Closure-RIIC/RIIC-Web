import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";
import type { GachaRecordSource, StoredGachaRecord } from "@riic/arknights-domain/gacha-history";

const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const SOURCES: readonly GachaRecordSource[] = ["official", "browser", "import"];

type CompactPayloadV1 = {
  v: 1;
  cats: string[];
  pools: Array<[poolId: string, poolName: string]>;
  chars: Array<[charId: string, charName: string]>;
  /** [deltaMs, pos, catIdx, poolIdx, charIdx, flags(bit0=isNew, bit1..3=stars, bit4..5=source), batchIdx?] */
  draws: Array<[number, number, number, number, number, number, number?]>;
  batches?: NonNullable<StoredGachaRecord["importBatch"]>[];
};

function makeIntern<T>() {
  const list: T[] = [];
  const index = new Map<string, number>();
  return {
    list,
    id(key: string, value: T) {
      let idx = index.get(key);
      if (idx === undefined) {
        idx = list.length;
        list.push(value);
        index.set(key, idx);
      }
      return idx;
    },
  };
}

export function encodeGachaRecords(records: readonly StoredGachaRecord[]): Buffer {
  const ordered = [...records].sort((a, b) => a.timestamp - b.timestamp || a.pos - b.pos);
  const cats = makeIntern<string>();
  const pools = makeIntern<[string, string]>();
  const chars = makeIntern<[string, string]>();
  const batches = makeIntern<NonNullable<StoredGachaRecord["importBatch"]>>();
  let prevTs = 0;

  const draws: CompactPayloadV1["draws"] = ordered.map((record, i) => {
    const deltaMs = i === 0 ? record.timestamp : record.timestamp - prevTs;
    prevTs = record.timestamp;
    const sourceCode = Math.max(0, SOURCES.indexOf(record.source));
    const flags = (record.isNew ? 1 : 0) | ((record.stars & 0x7) << 1) | ((sourceCode & 0x3) << 4);
    const draw: CompactPayloadV1["draws"][number] = [
      deltaMs,
      record.pos,
      cats.id(record.category, record.category),
      pools.id(`${record.poolId}\u0000${record.poolName}`, [record.poolId, record.poolName]),
      chars.id(`${record.charId}\u0000${record.charName}`, [record.charId, record.charName]),
      flags,
    ];
    if (record.importBatch) draw.push(batches.id(record.importBatch.id, record.importBatch));
    return draw;
  });

  const payload: CompactPayloadV1 = { v: 1, cats: cats.list, pools: pools.list, chars: chars.list, draws };
  if (batches.list.length) payload.batches = batches.list;
  return brotliCompressSync(Buffer.from(JSON.stringify(payload), "utf8"), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
  });
}

export function decodeGachaRecords(blob: Buffer): StoredGachaRecord[] {
  const raw = brotliDecompressSync(blob, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  const parsed = JSON.parse(raw.toString("utf8")) as Partial<CompactPayloadV1>;
  if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.cats) || !Array.isArray(parsed.pools)
    || !Array.isArray(parsed.chars) || !Array.isArray(parsed.draws)) {
    throw new Error("紧凑抽卡归档数据已损坏或版本不受支持。");
  }
  let currentTs = 0;
  const records: StoredGachaRecord[] = parsed.draws.map((tuple, i) => {
    if (!Array.isArray(tuple) || tuple.length < 6) throw new Error("紧凑抽卡归档记录条目损坏。");
    const [deltaMs, pos, catIdx, poolIdx, charIdx, flags, batchIdx] = tuple;
    const importBatch = batchIdx === undefined ? undefined : parsed.batches?.[batchIdx];
    if (batchIdx !== undefined && !importBatch) throw new Error("紧凑抽卡归档批次索引越界。");
    currentTs = i === 0 ? deltaMs : currentTs + deltaMs;
    const category = parsed.cats![catIdx];
    const pool = parsed.pools![poolIdx];
    const char = parsed.chars![charIdx];
    if (category === undefined || !pool || !char) throw new Error("紧凑抽卡归档字典索引越界。");
    const [poolId, poolName] = pool;
    const [charId, charName] = char;
    return {
      id: `${category}:${poolId}:${charId || charName}:${currentTs}:${pos}`,
      category,
      poolId,
      poolName,
      charId,
      charName,
      stars: (flags >> 1) & 0x7,
      isNew: (flags & 1) === 1,
      timestamp: currentTs,
      pos,
      source: SOURCES[(flags >> 4) & 0x3] ?? "import",
      ...(importBatch && { importBatch }),
    };
  });
  return records.sort((a, b) => b.timestamp - a.timestamp || b.pos - a.pos);
}
