import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadEnvConfig } from "./load-env.mjs";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool, type PoolClient } from "pg";


const ONLINE_PLAN_TASK_INDEX_MANIFEST_VERSION = 1;
const MIGRATION_ADVISORY_LOCK_NAME = "riic-web:migrate-db:v1";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

export interface JournalMigrationEntry {
  idx: number;
  tag: string;
  when: number;
  hash: string;
}

export interface AppliedMigrationRow {
  id?: number | string;
  hash: string;
  created_at: number | string;
}

export interface MigrationPreflightResult {
  ok: boolean;
  appliedCount: number;
  maxAppliedCreatedAt: number | null;
  pendingTags: string[];
  errors: string[];
}

export class MigrationLedgerPreflightError extends Error {
  readonly errors: string[];

  constructor(errors: string[]) {
    super(`Drizzle migration ledger preflight failed (fail-closed):\n- ${errors.join("\n- ")}`);
    this.name = "MigrationLedgerPreflightError";
    this.errors = errors;
  }
}

/**
 * Compute Drizzle-compatible SHA-256 hash of a migration SQL file (matches drizzle-orm 0.45.4 migrator.js).
 */
export function computeDrizzleMigrationHash(sqlContent: string): string {
  return crypto.createHash("sha256").update(sqlContent).digest("hex");
}

/**
 * Load committed migrations from `<migrationsFolder>/meta/_journal.json` and hash each `<tag>.sql`.
 */
export function loadJournalMigrations(migrationsFolder = "drizzle"): JournalMigrationEntry[] {
  const journalPath = path.join(migrationsFolder, "meta", "_journal.json");
  if (!fs.existsSync(journalPath)) {
    throw new Error(`Migration journal not found: ${journalPath}`);
  }
  const journal = JSON.parse(fs.readFileSync(journalPath).toString()) as {
    entries?: Array<{ idx?: unknown; tag?: unknown; when?: unknown }>;
  };
  if (!Array.isArray(journal.entries) || journal.entries.length === 0) {
    throw new Error(`Migration journal contains no entries: ${journalPath}`);
  }
  return journal.entries.map((entry, index) => {
    const tag = typeof entry.tag === "string" ? entry.tag.trim() : "";
    const when = Number(entry.when);
    const idx = typeof entry.idx === "number" ? entry.idx : index;
    if (!tag || !Number.isFinite(when)) {
      throw new Error(`Invalid journal entry at index ${index} in ${journalPath}`);
    }
    const sqlPath = path.join(migrationsFolder, `${tag}.sql`);
    if (!fs.existsSync(sqlPath)) {
      throw new Error(`Missing migration SQL file referenced by journal: ${sqlPath}`);
    }
    const query = fs.readFileSync(sqlPath).toString();
    return {
      idx,
      tag,
      when,
      hash: computeDrizzleMigrationHash(query),
    };
  });
}

/**
 * Pure read-only preflight check against Drizzle's timestamp-only migration ledger.
 *
 * Blocks two fatal divergence classes fail-closed:
 * 1. Silent-skip timestamp inversion: DB max `created_at` >= an unapplied journal entry's `when`
 *    (Drizzle only executes migrations with `folderMillis > max(created_at)`).
 * 2. Orphan / drifted hash: DB contains an applied migration hash absent from the journal
 *    or mismatched at the applied prefix position.
 */
function ledgerTupleKey(createdAt: number, hash: string): string {
  return `${createdAt}:${hash}`;
}

export function validateMigrationLedgerPreflight(
  journalMigrations: readonly JournalMigrationEntry[],
  appliedMigrations: readonly AppliedMigrationRow[],
): MigrationPreflightResult {
  const errors: string[] = [];

  if (!Array.isArray(journalMigrations) || journalMigrations.length === 0) {
    return {
      ok: false,
      appliedCount: appliedMigrations.length,
      maxAppliedCreatedAt: null,
      pendingTags: [],
      errors: ["Migration journal is empty; refusing to run migrations."],
    };
  }

  const journalByKey = new Map<string, { entry: JournalMigrationEntry; position: number }>();
  const seenTags = new Set<string>();
  for (let i = 0; i < journalMigrations.length; i += 1) {
    const entry = journalMigrations[i]!;
    if (!entry.tag || seenTags.has(entry.tag)) {
      errors.push(`Duplicate or empty journal tag at position ${i}: ${entry.tag || "<empty>"}`);
    }
    seenTags.add(entry.tag);
    if (!Number.isFinite(entry.when)) {
      errors.push(`Journal entry ${entry.tag} has non-finite timestamp: ${String(entry.when)}`);
    }
    if (!SHA256_HEX_RE.test(entry.hash)) {
      errors.push(`Journal entry ${entry.tag} has invalid sha256 hash: ${entry.hash}`);
    }
    if (i > 0) {
      const prev = journalMigrations[i - 1]!;
      if (Number.isFinite(prev.when) && Number.isFinite(entry.when) && entry.when <= prev.when) {
        errors.push(
          `Journal timestamp inversion detected: ${entry.tag} (when=${entry.when}) is not strictly greater than preceding ${prev.tag} (when=${prev.when}); Drizzle would silently skip ${entry.tag}.`,
        );
      }
    }
    const tupleKey = ledgerTupleKey(entry.when, entry.hash);
    if (journalByKey.has(tupleKey)) {
      errors.push(`Duplicate migration ledger tuple (when=${entry.when}, hash=${entry.hash}) for tag ${entry.tag}`);
    } else {
      journalByKey.set(tupleKey, { entry, position: i });
    }
  }

  if (appliedMigrations.length === 0) {
    return {
      ok: errors.length === 0,
      appliedCount: 0,
      maxAppliedCreatedAt: null,
      pendingTags: journalMigrations.map((entry) => entry.tag),
      errors,
    };
  }

  const normalizedApplied = appliedMigrations.map((row, index) => {
    const createdAt = Number(row.created_at);
    const hash = typeof row.hash === "string" ? row.hash.trim() : "";
    if (!hash) {
      errors.push(`Applied migration row #${index} has empty hash.`);
    }
    if (!Number.isFinite(createdAt)) {
      errors.push(`Applied migration row #${index} (hash=${hash || "<empty>"}) has non-finite created_at=${String(row.created_at)}.`);
    }
    return { id: row.id ?? index + 1, hash, createdAt };
  });

  const finiteCreatedAts = normalizedApplied
    .map((row) => row.createdAt)
    .filter((value) => Number.isFinite(value));
  const maxAppliedCreatedAt = finiteCreatedAts.length > 0 ? Math.max(...finiteCreatedAts) : null;
  const appliedKeySet = new Set(normalizedApplied.map((row) => ledgerTupleKey(row.createdAt, row.hash)));

  // Divergence class 2: orphan (created_at, hash) record in DB absent from committed journal.
  for (const row of normalizedApplied) {
    if (!row.hash || !Number.isFinite(row.createdAt)) continue;
    const tupleKey = ledgerTupleKey(row.createdAt, row.hash);
    if (!journalByKey.has(tupleKey)) {
      errors.push(
        `Orphan migration drift: database ledger contains unknown (created_at=${row.createdAt}, hash=${row.hash}, id=${row.id}) absent from committed drizzle/meta/_journal.json. Reconcile the diverged branch with a new additive migration instead of rewriting history.`,
      );
    }
  }

  // Divergence class 1: unapplied journal migration whose `when` <= DB max `created_at`
  // would be silently skipped by Drizzle's `lastDbMigration.created_at < migration.folderMillis` check.
  const pendingTags: string[] = [];
  for (const entry of journalMigrations) {
    const tupleKey = ledgerTupleKey(entry.when, entry.hash);
    if (appliedKeySet.has(tupleKey)) continue;
    pendingTags.push(entry.tag);
    if (maxAppliedCreatedAt !== null && entry.when <= maxAppliedCreatedAt) {
      const blockingRow = normalizedApplied.find((row) => row.createdAt === maxAppliedCreatedAt);
      const blockingLabel = blockingRow
        ? `${journalByKey.get(ledgerTupleKey(blockingRow.createdAt, blockingRow.hash))?.entry.tag ?? blockingRow.hash} (created_at=${blockingRow.createdAt})`
        : `created_at=${maxAppliedCreatedAt}`;
      errors.push(
        `Silent-skip divergence detected: unapplied journal migration ${entry.tag} (when=${entry.when}, hash=${entry.hash}) has when <= database max applied ${blockingLabel}. Drizzle would silently skip this migration; stop and reconcile with a forward additive migration.`,
      );
    }
  }

  // Strict prefix position check when no silent-skip or orphan already explained the mismatch.
  if (errors.length === 0) {
    const sortedApplied = [...normalizedApplied].sort((a, b) => a.createdAt - b.createdAt);
    for (let i = 0; i < sortedApplied.length; i += 1) {
      const dbRow = sortedApplied[i]!;
      const expected = journalMigrations[i];
      if (!expected || dbRow.createdAt !== expected.when || dbRow.hash !== expected.hash) {
        errors.push(
          `Applied ledger prefix mismatch at position ${i}: database has (created_at=${dbRow.createdAt}, hash=${dbRow.hash}), expected journal entry ${expected?.tag ?? "<none>"} (when=${expected?.when ?? "<none>"}, hash=${expected?.hash ?? "<none>"}).`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    appliedCount: normalizedApplied.length,
    maxAppliedCreatedAt,
    pendingTags,
    errors,
  };
}

export function assertMigrationLedgerPreflight(
  journalMigrations: readonly JournalMigrationEntry[],
  appliedMigrations: readonly AppliedMigrationRow[],
): MigrationPreflightResult {
  const result = validateMigrationLedgerPreflight(journalMigrations, appliedMigrations);
  if (!result.ok) {
    throw new MigrationLedgerPreflightError(result.errors);
  }
  return result;
}

export async function runMigrationLedgerPreflight(
  client: Pick<PoolClient, "query">,
  migrationsFolder = "drizzle",
): Promise<MigrationPreflightResult> {
  const journalMigrations = loadJournalMigrations(migrationsFolder);
  const tableCheck = await client.query<{ table_name: string | null }>(
    `SELECT to_regclass('drizzle.__drizzle_migrations') AS table_name`,
  );
  const exists = Boolean(tableCheck.rows[0]?.table_name);
  let appliedRows: AppliedMigrationRow[] = [];
  if (exists) {
    const existing = await client.query<AppliedMigrationRow>(
      `SELECT id, hash, created_at FROM "drizzle"."__drizzle_migrations" ORDER BY created_at ASC, id ASC`,
    );
    appliedRows = existing.rows;
  }
  return assertMigrationLedgerPreflight(journalMigrations, appliedRows);
}

const onlinePlanTaskIndexes = [
  {
    name: "plan_task_active_expires_idx",
    columns: ["status", "expires_at"],
  },
  {
    name: "plan_task_account_active_idx",
    columns: ["account_class", "status", "expires_at"],
  },
  {
    name: "plan_task_ip_active_idx",
    columns: ["request_ip_hmac", "status", "expires_at"],
  },
] as const;

function normalizeIndexDefinition(value: string): string {
  return value.replaceAll('"', "").replace(/\s+/g, " ").trim().toLowerCase();
}

function onlineIndexSql(index: typeof onlinePlanTaskIndexes[number]) {
  const columns = index.columns.map((column) => `"${column}"`).join(",");
  return {
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${index.name}" ON "app"."plan_task" USING btree (${columns})`,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "app"."${index.name}"`,
    expected: normalizeIndexDefinition(
      `CREATE INDEX ${index.name} ON app.plan_task USING btree (${index.columns.join(", ")})`,
    ),
  };
}

async function ensureOnlinePlanTaskIndexes(client: PoolClient): Promise<void> {
  await client.query("SET statement_timeout = 0");
  await client.query("SET lock_timeout = '5s'");
  for (const index of onlinePlanTaskIndexes) {
    const sql = onlineIndexSql(index);
    const existing = await client.query<{ valid: boolean; definition: string }>(
      `SELECT pg_index.indisvalid AS valid, pg_get_indexdef(pg_index.indexrelid) AS definition
       FROM pg_index
       JOIN pg_class ON pg_class.oid = pg_index.indexrelid
       JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
       WHERE pg_namespace.nspname = 'app' AND pg_class.relname = $1`,
      [index.name],
    );
    const current = existing.rows[0];
    if (current && (!current.valid || normalizeIndexDefinition(current.definition) !== sql.expected)) {
      await client.query(sql.drop);
    }
    await client.query(sql.create);
    const verified = await client.query<{ valid: boolean; definition: string }>(
      `SELECT pg_index.indisvalid AS valid, pg_get_indexdef(pg_index.indexrelid) AS definition
       FROM pg_index
       JOIN pg_class ON pg_class.oid = pg_index.indexrelid
       JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
       WHERE pg_namespace.nspname = 'app' AND pg_class.relname = $1`,
      [index.name],
    );
    const installed = verified.rows[0];
    if (
      installed?.valid !== true
      || normalizeIndexDefinition(installed.definition) !== sql.expected
    ) {
      throw new Error(`Online index manifest v${ONLINE_PLAN_TASK_INDEX_MANIFEST_VERSION} did not install ${index.name}.`);
    }
  }
}

export async function main(): Promise<void> {
  loadEnvConfig(process.cwd());
  const url = process.env.DATABASE_MIGRATION_URL?.trim();
  if (!url) throw new Error("DATABASE_MIGRATION_URL is required to run committed migrations.");
  const pool = new Pool({ connectionString: url, max: 1 });
  const client = await pool.connect();
  let migrationLockHeld = false;
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [MIGRATION_ADVISORY_LOCK_NAME]);
    migrationLockHeld = true;
    await client.query("SET lock_timeout = '5s'");
    await client.query("SET statement_timeout = '5min'");
    const preflight = await runMigrationLedgerPreflight(client, "drizzle");
    console.log(
      `Drizzle migration ledger preflight passed (applied=${preflight.appliedCount}, pending=${preflight.pendingTags.length}).`,
    );
    await migrate(drizzle({ client }), { migrationsFolder: "drizzle" });
    await ensureOnlinePlanTaskIndexes(client);
    // LangGraph has its own versioned schema. Only the migration role runs its DDL.
    const { PostgresSaver } = await import("@langchain/langgraph-checkpoint-postgres");
    const { AGENT_CHECKPOINT_SCHEMA } = await import("../packages/agent-core/src/runtime/checkpointer.ts");
    const checkpointPool = new Pool({ connectionString: url, max: 1 });
    try {
      await new PostgresSaver(checkpointPool, undefined, { schema: AGENT_CHECKPOINT_SCHEMA }).setup();
    } finally {
      await checkpointPool.end();
    }
    const runtimeUrl = process.env.DATABASE_URL?.trim();
    if (runtimeUrl) {
      const runtimeRole = decodeURIComponent(new URL(runtimeUrl).username);
      if (!runtimeRole) throw new Error("DATABASE_URL must include the runtime role name.");
      const role = `"${runtimeRole.replaceAll('"', '""')}"`;
      await client.query(`GRANT USAGE ON SCHEMA agent_langgraph TO ${role}`);
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON agent_langgraph.checkpoints, agent_langgraph.checkpoint_blobs, agent_langgraph.checkpoint_writes TO ${role}`);
      await client.query(`GRANT USAGE ON SCHEMA app TO ${role}`);
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app TO ${role}`);
      await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app TO ${role}`);
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`);
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT USAGE, SELECT ON SEQUENCES TO ${role}`);
    }
    console.log("Committed database migrations applied.");
  } finally {
    if (migrationLockHeld) {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [MIGRATION_ADVISORY_LOCK_NAME]).catch(() => undefined);
    }
    client.release();
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
