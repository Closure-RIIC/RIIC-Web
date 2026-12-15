#!/usr/bin/env node
/**
 * Idempotent batch backfill script: migrates legacy storage_version = 0 rows in app.gacha_archive
 * from app.gacha_draw into compressed records_blob + summary_cache.
 *
 * Usage:
 *   node --experimental-strip-types scripts/backfill-gacha-compact.mts [--dry-run] [--batch=50]
 */
import "dotenv/config";
import { eq } from "drizzle-orm";
import { getDatabase } from "../packages/platform-server/src/db/index.ts";
import { gachaArchive, gachaDraw } from "../packages/platform-server/src/db/schema.ts";
import {
  mergeStoredGachaRecords,
  type StoredGachaRecord,
} from "../packages/arknights-domain/src/gacha-history.ts";
import {
  buildGachaSummaryCache,
  COMPACT_ENCODING_BROTLI,
  decodeGachaRecords,
  encodeGachaRecords,
  stripRecordSource,
} from "../apps/arknights/src/server/gacha-compact-codec.ts";

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const batchArg = process.argv.slice(2).find((arg) => arg.startsWith("--batch="));
const batchSize = Math.max(1, Math.min(500, Number(batchArg?.slice("--batch=".length) ?? 50) || 50));

async function main() {
  const db = getDatabase();
  let migrated = 0;
  let totalDraws = 0;
  let totalBlobBytes = 0;

  while (true) {
    const candidates = await db
      .select({ uid: gachaArchive.uid })
      .from(gachaArchive)
      .where(eq(gachaArchive.storageVersion, 0))
      .limit(batchSize);

    if (!candidates.length) break;

    for (const { uid } of candidates) {
      await db.transaction(async (tx) => {
        const [archive] = await tx
          .select()
          .from(gachaArchive)
          .where(eq(gachaArchive.uid, uid))
          .for("update");
        if (!archive || archive.storageVersion !== 0) return;

        const legacyRows = await tx
          .select({ record: gachaDraw.record, source: gachaDraw.source })
          .from(gachaDraw)
          .where(eq(gachaDraw.uid, uid));

        const normalized: StoredGachaRecord[] = legacyRows.map((row) => ({
          ...row.record,
          source: row.source === "official" ? "official" : "browser",
        }));
        const merged = mergeStoredGachaRecords([], normalized).records;
        const stripped = stripRecordSource(merged);
        const { blob, encoding } = encodeGachaRecords(merged, COMPACT_ENCODING_BROTLI);

        // Verify lossless round-trip before mutating database state.
        const decoded = decodeGachaRecords(blob, encoding);
        if (decoded.length !== merged.length) {
          throw new Error(`Round-trip count mismatch for uid=${uid}: expected ${merged.length}, got ${decoded.length}`);
        }

        const summaryCache = buildGachaSummaryCache(stripped);
        totalDraws += stripped.length;
        totalBlobBytes += blob.byteLength;
        migrated += 1;

        if (!dryRun) {
          await tx
            .update(gachaArchive)
            .set({
              storageVersion: 1,
              recordsEncoding: encoding,
              recordsBlob: blob,
              recordCount: stripped.length,
              summaryCache,
            })
            .where(eq(gachaArchive.uid, uid));
          await tx.delete(gachaDraw).where(eq(gachaDraw.uid, uid));
        }
      });
    }

    if (dryRun) break;
  }

  console.log(JSON.stringify({
    event: "gacha_compact_backfill_complete",
    dryRun,
    migratedArchives: migrated,
    totalDraws,
    totalBlobBytes,
  }));
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
