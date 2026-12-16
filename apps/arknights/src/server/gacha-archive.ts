import "@tanstack/react-start/server-only";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { getDatabase } from "@riic/platform-server/db";
import { gachaArchive, gachaDraw } from "@riic/platform-server/db/schema";
import { PublicApiError } from "@riic/platform-server/api-contract";
import {
  listGachaImportBatches,
  mergeStoredGachaRecords,
  type GachaImportBatch,
  type GachaHistory,
  type GachaRecordSource,
  type GachaSummaryCache,
  type StoredGachaRecord,
} from "@riic/arknights-domain/gacha-history";
import {
  buildGachaSummaryCache,
  COMPACT_ENCODING_BROTLI,
  decodeGachaRecords,
  encodeGachaRecords,
  stripRecordSource,
} from "./gacha-compact-codec.ts";

export type GachaArchiveListEntry = {
  uid: string;
  nickname: string;
  savedAt: Date | null;
  recordCount: number;
};

type ArchiveHistory = GachaHistory & { importBatches: GachaImportBatch[] };

export type GachaArchiveSaveResult = {
  history: ArchiveHistory;
  addedCount: number;
  skippedDuplicateCount: number;
  upgradedCount: number;
};

export type GachaArchiveSummaryRecord = {
  uid: string;
  nickname: string;
  savedAt: string;
  warnings: string[];
  storageVersion: number;
  recordCount: number;
  summaryCache: GachaSummaryCache | null;
};

export async function listGachaArchives(owner: string): Promise<Array<{ uid: string; nickname: string }>> {
  return getDatabase()
    .select({ uid: gachaArchive.uid, nickname: gachaArchive.nickname })
    .from(gachaArchive)
    .where(eq(gachaArchive.userId, owner))
    .orderBy(gachaArchive.createdAt, gachaArchive.uid);
}

export async function listSavedGachaArchives(owner: string): Promise<GachaArchiveListEntry[]> {
  return getDatabase()
    .select({
      uid: gachaArchive.uid,
      nickname: gachaArchive.nickname,
      savedAt: gachaArchive.savedAt,
      recordCount: gachaArchive.recordCount,
    })
    .from(gachaArchive)
    .where(eq(gachaArchive.userId, owner))
    .orderBy(desc(gachaArchive.savedAt), gachaArchive.uid);
}

export async function readGachaSummaryCache(owner: string, uid: string): Promise<GachaArchiveSummaryRecord | null> {
  const [archive] = await getDatabase()
    .select({
      uid: gachaArchive.uid,
      nickname: gachaArchive.nickname,
      savedAt: gachaArchive.savedAt,
      warnings: gachaArchive.warnings,
      storageVersion: gachaArchive.storageVersion,
      recordCount: gachaArchive.recordCount,
      summaryCache: gachaArchive.summaryCache,
    })
    .from(gachaArchive)
    .where(and(eq(gachaArchive.uid, uid), eq(gachaArchive.userId, owner)));
  if (!archive?.savedAt) return null;
  return {
    uid: archive.uid,
    nickname: archive.nickname,
    savedAt: archive.savedAt.toISOString(),
    warnings: archive.warnings,
    storageVersion: archive.storageVersion,
    recordCount: archive.recordCount,
    summaryCache: archive.summaryCache ?? null,
  };
}

type ArchiveRow = typeof gachaArchive.$inferSelect;
type Transaction = Parameters<Parameters<ReturnType<typeof getDatabase>["transaction"]>[0]>[0];

async function storedRecords(tx: Transaction, archive: ArchiveRow): Promise<StoredGachaRecord[]> {
  if (archive.storageVersion === 1) {
    return archive.recordsBlob ? decodeGachaRecords(Buffer.from(archive.recordsBlob), archive.recordsEncoding) : [];
  }
  const rows = await tx.select({ record: gachaDraw.record, source: gachaDraw.source })
    .from(gachaDraw).where(eq(gachaDraw.uid, archive.uid));
  return rows.map(({ record, source }) => ({ ...record, source }))
    .sort((a, b) => b.timestamp - a.timestamp || b.pos - a.pos);
}

function historyView(archive: ArchiveRow, records: StoredGachaRecord[]): ArchiveHistory {
  return {
    uid: archive.uid, nickname: archive.nickname, warnings: archive.warnings,
    fetchedAt: archive.savedAt!.toISOString(),
    records: stripRecordSource(records), importBatches: listGachaImportBatches(records),
  };
}

export async function readGachaArchive(owner: string, uid: string): Promise<ArchiveHistory | null> {
  return getDatabase().transaction(async (tx) => {
    const [archive] = await tx.select().from(gachaArchive)
      .where(and(eq(gachaArchive.uid, uid), eq(gachaArchive.userId, owner)));
    if (!archive?.savedAt) return null;
    return historyView(archive, await storedRecords(tx, archive));
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function writeRecords(tx: Transaction, archive: ArchiveRow, records: StoredGachaRecord[]) {
  const now = new Date();
  const history = historyView({ ...archive, savedAt: now }, records);
  const { blob, encoding } = encodeGachaRecords(records, COMPACT_ENCODING_BROTLI);
  await tx.update(gachaArchive).set({
    nickname: history.nickname,
    savedAt: now,
    warnings: history.warnings,
    storageVersion: 1,
    recordsEncoding: encoding,
    recordsBlob: blob,
    recordCount: records.length,
    summaryCache: buildGachaSummaryCache(history.records, now.getTime()),
  }).where(and(eq(gachaArchive.uid, archive.uid), eq(gachaArchive.userId, archive.userId)));
  if (archive.storageVersion === 0) {
    await tx.delete(gachaDraw).where(eq(gachaDraw.uid, archive.uid));
  }
  return history;
}

export async function saveGachaArchiveWithStats(
  owner: string, history: GachaHistory, source: GachaRecordSource,
): Promise<GachaArchiveSaveResult> {
  return getDatabase().transaction(async (tx) => {
    await tx.insert(gachaArchive).values({ uid: history.uid, userId: owner, nickname: history.nickname })
      .onConflictDoNothing({ target: gachaArchive.uid });
    const [archive] = await tx.select().from(gachaArchive).where(eq(gachaArchive.uid, history.uid)).for("update");
    if (!archive || archive.userId !== owner) {
      throw new PublicApiError("AIC-AUTH-2006", { message: "该明日方舟角色的寻访档案已绑定其他网站账号，不能转移。" });
    }
    const existing = await storedRecords(tx, archive);
    const importBatch = source === "import" ? { id: randomUUID(), importedAt: new Date().toISOString() } : undefined;
    const incoming = history.records.map(record => ({ ...record, source, importBatch }));
    const { records, ...stats } = mergeStoredGachaRecords(existing, incoming);
    if (source === "import" && stats.addedCount === 0 && archive.savedAt) {
      return { history: historyView(archive, existing), ...stats };
    }
    const saved = await writeRecords(tx, {
      ...archive, nickname: history.nickname || archive.nickname,
      warnings: source === "official" ? history.warnings : archive.warnings,
    }, records);
    return { history: saved, ...stats };
  });
}

export async function saveGachaArchive(owner: string, history: GachaHistory, source: GachaRecordSource) {
  return (await saveGachaArchiveWithStats(owner, history, source)).history;
}

export async function undoGachaImport(owner: string, uid: string, batchId: string) {
  return getDatabase().transaction(async (tx) => {
    const [archive] = await tx.select().from(gachaArchive)
      .where(and(eq(gachaArchive.uid, uid), eq(gachaArchive.userId, owner))).for("update");
    if (!archive?.savedAt) throw new PublicApiError("AIC-REQ-1001");
    const existing = await storedRecords(tx, archive);
    const kept = existing.filter(record => record.source !== "import" || record.importBatch?.id !== batchId);
    if (kept.length === existing.length) throw new PublicApiError("AIC-REQ-1001");
    if (kept.length) return writeRecords(tx, archive, kept);
    await emptyArchive(tx, uid);
    return null;
  });
}

async function emptyArchive(tx: Transaction, uid: string) {
  await tx.delete(gachaDraw).where(eq(gachaDraw.uid, uid));
  await tx.update(gachaArchive).set({
    savedAt: null, warnings: [], storageVersion: 1, recordsEncoding: null,
    recordsBlob: null, recordCount: 0, summaryCache: null,
  }).where(eq(gachaArchive.uid, uid));
}

export async function clearGachaArchive(owner: string, uid: string) {
  await getDatabase().transaction(async (tx) => {
    const [archive] = await tx
      .select()
      .from(gachaArchive)
      .where(and(eq(gachaArchive.uid, uid), eq(gachaArchive.userId, owner)))
      .for("update");
    if (!archive) throw new PublicApiError("AIC-REQ-1001");
    await emptyArchive(tx, uid);
  });
}
