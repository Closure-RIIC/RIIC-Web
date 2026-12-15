import "@tanstack/react-start/server-only";
import { and, desc, eq } from "drizzle-orm";
import { getDatabase } from "@riic/platform-server/db";
import { gachaArchive, gachaDraw } from "@riic/platform-server/db/schema";
import { PublicApiError } from "@riic/platform-server/api-contract";
import {
  mergeStoredGachaRecords,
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

export type GachaArchiveSaveResult = {
  history: GachaHistory;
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

export async function getOwnedGachaArchiveMeta(owner: string, uid: string): Promise<{ uid: string; nickname: string } | null> {
  const [row] = await getDatabase()
    .select({ uid: gachaArchive.uid, nickname: gachaArchive.nickname })
    .from(gachaArchive)
    .where(and(eq(gachaArchive.uid, uid), eq(gachaArchive.userId, owner)));
  return row ?? null;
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

export async function readGachaArchive(owner: string, uid: string): Promise<GachaHistory | null> {
  const [archive] = await getDatabase()
    .select()
    .from(gachaArchive)
    .where(and(eq(gachaArchive.uid, uid), eq(gachaArchive.userId, owner)));
  if (!archive?.savedAt) return null;

  if (archive.storageVersion >= 1 && archive.recordsBlob) {
    const decoded = decodeGachaRecords(Buffer.from(archive.recordsBlob), archive.recordsEncoding);
    return {
      uid,
      nickname: archive.nickname,
      warnings: archive.warnings,
      fetchedAt: archive.savedAt.toISOString(),
      records: stripRecordSource(decoded),
    };
  }

  // Legacy read-through fallback for storage_version = 0 rows still stored in app.gacha_draw.
  const rows = await getDatabase()
    .select({ record: gachaDraw.record })
    .from(gachaDraw)
    .where(eq(gachaDraw.uid, uid));
  return {
    uid,
    nickname: archive.nickname,
    warnings: archive.warnings,
    fetchedAt: archive.savedAt.toISOString(),
    records: rows
      .map((row) => row.record)
      .sort((a, b) => b.timestamp - a.timestamp || b.pos - a.pos),
  };
}

/** Call only with a role verified by upstream authorization, bound Skland account, or existing archive ownership. */
export async function saveGachaArchiveWithStats(
  owner: string,
  history: GachaHistory,
  source: GachaRecordSource,
): Promise<GachaArchiveSaveResult> {
  const now = new Date();
  let mergeStats = { addedCount: 0, skippedDuplicateCount: 0, upgradedCount: 0 };
  let finalRecords: StoredGachaRecord[] = [];
  let finalWarnings: string[] = [];

  await getDatabase().transaction(async (tx) => {
    await tx
      .insert(gachaArchive)
      .values({ uid: history.uid, userId: owner, nickname: history.nickname })
      .onConflictDoNothing({ target: gachaArchive.uid });

    const [archive] = await tx
      .select()
      .from(gachaArchive)
      .where(eq(gachaArchive.uid, history.uid))
      .for("update");

    if (!archive || archive.userId !== owner) {
      throw new PublicApiError("AIC-AUTH-2006", {
        message: "该明日方舟角色的寻访档案已绑定其他网站账号，不能转移。",
      });
    }

    let existing: StoredGachaRecord[] = [];
    if (archive.storageVersion >= 1 && archive.recordsBlob) {
      existing = decodeGachaRecords(Buffer.from(archive.recordsBlob), archive.recordsEncoding);
    } else {
      const legacyRows = await tx
        .select({ record: gachaDraw.record, source: gachaDraw.source })
        .from(gachaDraw)
        .where(eq(gachaDraw.uid, history.uid));
      existing = legacyRows.map((row) => ({
        ...row.record,
        source: row.source === "official" ? "official" : "browser",
      }));
    }

    const incoming: StoredGachaRecord[] = history.records.map((record) => ({
      ...record,
      source,
    }));

    const merged = mergeStoredGachaRecords(existing, incoming);
    finalRecords = merged.records;
    mergeStats = {
      addedCount: merged.addedCount,
      skippedDuplicateCount: merged.skippedDuplicateCount,
      upgradedCount: merged.upgradedCount,
    };

    const stripped = stripRecordSource(finalRecords);
    const { blob, encoding } = encodeGachaRecords(finalRecords, COMPACT_ENCODING_BROTLI);
    const summaryCache = buildGachaSummaryCache(stripped, now.getTime());
    finalWarnings = source === "official" ? history.warnings : archive.warnings;

    await tx
      .update(gachaArchive)
      .set({
        nickname: history.nickname || archive.nickname,
        savedAt: now,
        warnings: finalWarnings,
        storageVersion: 1,
        recordsEncoding: encoding,
        recordsBlob: blob,
        recordCount: stripped.length,
        summaryCache,
      })
      .where(and(eq(gachaArchive.uid, history.uid), eq(gachaArchive.userId, owner)));

    // Clean up legacy row-per-draw entries once upgraded to compact storage in the same transaction.
    if (archive.storageVersion === 0) {
      await tx.delete(gachaDraw).where(eq(gachaDraw.uid, history.uid));
    }
  });

  return {
    history: {
      uid: history.uid,
      nickname: history.nickname,
      warnings: finalWarnings,
      fetchedAt: now.toISOString(),
      records: stripRecordSource(finalRecords),
    },
    ...mergeStats,
  };
}

export async function saveGachaArchive(
  owner: string,
  history: GachaHistory,
  source: GachaRecordSource,
): Promise<GachaHistory> {
  const result = await saveGachaArchiveWithStats(owner, history, source);
  return result.history;
}

export async function clearGachaArchive(owner: string, uid: string) {
  await getDatabase().transaction(async (tx) => {
    const [archive] = await tx
      .select()
      .from(gachaArchive)
      .where(and(eq(gachaArchive.uid, uid), eq(gachaArchive.userId, owner)))
      .for("update");
    if (!archive) throw new PublicApiError("AIC-REQ-1001");
    await tx.delete(gachaDraw).where(eq(gachaDraw.uid, uid));
    await tx
      .update(gachaArchive)
      .set({
        savedAt: null,
        warnings: [],
        storageVersion: 1,
        recordsEncoding: null,
        recordsBlob: null,
        recordCount: 0,
        summaryCache: null,
      })
      .where(eq(gachaArchive.uid, uid));
  });
}
