import { createHash, randomUUID } from "node:crypto";

import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";

import { PRIVACY_VERSION, TERMS_VERSION } from "@riic/arknights-domain/legal-policy";
import type { BaseBlueprint, OperBoxEntry, PublicPlanData, SolverObservation } from "@riic/arknights-domain/types";
import { isBusinessDatabaseEnabled, isPlanCacheEnabled, PLAN_CACHE_TTL_MS, planCacheHmacKey } from "./business-config";
import { recordPlanRunInTx, type PlanRunSummaryInput } from "./business-records";
import { getDatabase } from "./db";
import { planCache, planCacheReference, planRun, policyConsent } from "./db/schema";
import { PUBLIC_PLAN_PROJECTION_VERSION, stablePlanCacheHmac } from "./plan-cache-key";
import { normalizeSolverOperbox } from "./plan-solver-input";
import { waitForPlanCache } from "./plan-cache-wait";
import { sanitizePublicPlanOutput } from "./public-plan";
import { planCacheLeaseDurationMs } from "./solver-timeout";

export type PlanCacheKeyInput = {
  layout: BaseBlueprint;
  operbox: OperBoxEntry[];
  sourceType: "sample" | "maa" | "skland";
  sourceName: string;
  rotation: string;
  fiammettaEnable: boolean;
  supportCombinationsEnable?: boolean;
  dataFingerprint?: string | null;
  solver: SolverObservation & { data_fingerprint?: string | null };
  signal?: AbortSignal;
};

export type PlanCacheSolverBinding = {
  solverExecutableSha256: string;
  protocolVersion: number;
  planSchemaVersion: number;
  dataFingerprint: string;
};

type CacheLease = {
  kind: "lease";
  keyHmac: string;
  leaseOwner: string;
  rotation: string;
  expectedSolver?: PlanCacheSolverBinding;
};
type CacheHit = {
  kind: "hit";
  keyHmac: string;
  cacheVersion: string;
  result: PublicPlanData;
  lookupDurationMs: number;
};
type CacheBypass = { kind: "bypass" };
export type PlanCacheResolution = CacheLease | CacheHit | CacheBypass;

function canonicalCacheValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalCacheValue).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalCacheValue(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function computePlanCacheVersion(row: {
  createdAt: Date | string;
  solverExecutableSha256: string;
  protocolVersion: number;
  planSchemaVersion: number;
  publicResult: unknown;
}): string {
  const createdIso = row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt);
  return createHash("sha256")
    .update(canonicalCacheValue({
      createdAt: createdIso,
      solverExecutableSha256: row.solverExecutableSha256,
      protocolVersion: row.protocolVersion,
      planSchemaVersion: row.planSchemaVersion,
      publicResult: row.publicResult,
    }))
    .digest("hex");
}

function dbClockNow() {
  return sql`clock_timestamp()`;
}

function dbClockNowPlusMs(ms: number) {
  const safeMs = Math.trunc(ms);
  return sql`clock_timestamp() + (${safeMs}::bigint * interval '1 millisecond')`;
}

export function hasCompleteCacheSolverIdentity(
  solver: (SolverObservation & { data_fingerprint?: string | null }) | null | undefined,
): solver is SolverObservation & {
  solver_executable_sha256: string;
  protocol_version: number;
  plan_schema_version: number;
  data_fingerprint: string;
} {
  if (!solver) return false;
  if (typeof solver.solver_executable_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(solver.solver_executable_sha256)) {
    return false;
  }
  if (typeof solver.protocol_version !== "number" || !Number.isInteger(solver.protocol_version)) {
    return false;
  }
  if (typeof solver.plan_schema_version !== "number" || !Number.isInteger(solver.plan_schema_version)) {
    return false;
  }
  if (typeof solver.data_fingerprint !== "string" || solver.data_fingerprint.trim().length === 0) {
    return false;
  }
  return true;
}

export function doesSolverMatchCacheLease(
  lease: Pick<CacheLease, "expectedSolver">,
  actualSolver: (SolverObservation & { data_fingerprint?: string | null }) | null | undefined,
): boolean {
  if (!hasCompleteCacheSolverIdentity(actualSolver)) return false;
  if (!lease.expectedSolver) return true;
  if (lease.expectedSolver.dataFingerprint.trim().length === 0) return false;
  return (
    actualSolver.solver_executable_sha256 === lease.expectedSolver.solverExecutableSha256
    && actualSolver.protocol_version === lease.expectedSolver.protocolVersion
    && actualSolver.plan_schema_version === lease.expectedSolver.planSchemaVersion
    && actualSolver.data_fingerprint.trim() === lease.expectedSolver.dataFingerprint.trim()
  );
}

export function createPlanCacheKey(input: PlanCacheKeyInput): string | null {
  if (!isPlanCacheEnabled()) return null;
  // Skland shares only solver results for the same complete input. Ownership is
  // recorded per request; credentials never belong in shared public results.
  const sha = input.solver.solver_executable_sha256;
  const protocol = input.solver.protocol_version;
  const schema = input.solver.plan_schema_version;
  const dataFingerprint = (input.dataFingerprint ?? input.solver.data_fingerprint ?? "").trim();
  if (
    !sha
    || typeof protocol !== "number"
    || !Number.isInteger(protocol)
    || typeof schema !== "number"
    || !Number.isInteger(schema)
    || dataFingerprint.length === 0
  ) {
    return null;
  }
  return stablePlanCacheHmac(planCacheHmacKey(), {
    layout: input.layout,
    operbox: normalizeSolverOperbox(input.operbox),
    sourceType: input.sourceType,
    sourceName: input.sourceName,
    rotation: input.rotation,
    fiammettaEnable: input.fiammettaEnable,
    supportCombinationsEnable: input.supportCombinationsEnable === true,
    dataFingerprint,
    publicProjectionVersion: PUBLIC_PLAN_PROJECTION_VERSION,
    solverExecutableSha256: sha,
    protocolVersion: protocol,
    planSchemaVersion: schema,
  });
}

function cachedResult(value: unknown, diagnosticId: string, durationMs: number, rotationKey: string): PublicPlanData | null {
  return sanitizePublicPlanOutput(value, { rotationKey, diagnosticId, durationMs });
}

async function readCacheState(keyHmac: string, startedAt: number, rotationKey: string): Promise<{ hit: CacheHit | null; leased: boolean }> {
  const [row] = await getDatabase().select({
    result: planCache.publicResult,
    createdAt: planCache.createdAt,
    createdAtText: sql<string>`${planCache.createdAt}::text`,
    solverExecutableSha256: planCache.solverExecutableSha256,
    protocolVersion: planCache.protocolVersion,
    planSchemaVersion: planCache.planSchemaVersion,
    leaseActive: sql<boolean>`(${planCache.leaseExpiresAt} is not null and ${planCache.leaseExpiresAt} > clock_timestamp())`,
  }).from(planCache).where(and(
    eq(planCache.keyHmac, keyHmac),
    gt(planCache.expiresAt, dbClockNow()),
  )).limit(1);
  if (!row) return { hit: null, leased: false };
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
  const result = cachedResult(row.result, randomUUID(), durationMs, rotationKey);
  if (!result) {
    if (row.result !== null) {
      await getDatabase().delete(planCache).where(and(
        eq(planCache.keyHmac, keyHmac),
        sql`${planCache.createdAt}::text = ${row.createdAtText}`,
        sql`${planCache.publicResult} is not null`,
      )).catch(() => undefined);
    }
    return { hit: null, leased: Boolean(row.leaseActive) };
  }
  const cacheVersion = computePlanCacheVersion({
    createdAt: row.createdAt,
    solverExecutableSha256: row.solverExecutableSha256,
    protocolVersion: row.protocolVersion,
    planSchemaVersion: row.planSchemaVersion,
    publicResult: row.result,
  });
  void getDatabase().update(planCache).set({
    hitCount: sql`${planCache.hitCount} + 1`,
    updatedAt: dbClockNow(),
  }).where(eq(planCache.keyHmac, keyHmac)).catch(() => undefined);
  return { hit: { kind: "hit", keyHmac, cacheVersion, result, lookupDurationMs: durationMs }, leased: false };
}

export async function lookupPlanCache(input: PlanCacheKeyInput): Promise<CacheHit | CacheBypass> {
  const startedAt = performance.now();
  let keyHmac: string | null;
  try { keyHmac = createPlanCacheKey(input); } catch { return { kind: "bypass" }; }
  if (!keyHmac) return { kind: "bypass" };
  try {
    return (await readCacheState(keyHmac, startedAt, input.rotation)).hit ?? { kind: "bypass" };
  } catch {
    return { kind: "bypass" };
  }
}

export async function resolvePlanCache(input: PlanCacheKeyInput): Promise<PlanCacheResolution> {
  const startedAt = performance.now();
  if (input.signal?.aborted) return { kind: "bypass" };
  let keyHmac: string | null;
  try { keyHmac = createPlanCacheKey(input); } catch { return { kind: "bypass" }; }
  if (!keyHmac) return { kind: "bypass" };
  const expectedSolver: PlanCacheSolverBinding = {
    solverExecutableSha256: input.solver.solver_executable_sha256!,
    protocolVersion: input.solver.protocol_version!,
    planSchemaVersion: input.solver.plan_schema_version!,
    dataFingerprint: (input.dataFingerprint ?? input.solver.data_fingerprint ?? "").trim(),
  };
  try {
    const leaseDuration = planCacheLeaseDurationMs();
    const resolution = await waitForPlanCache<CacheHit | CacheLease>({
      read: () => readCacheState(keyHmac, startedAt, input.rotation),
      timeoutMs: leaseDuration + 5_000,
      signal: input.signal,
      acquire: async () => {
        if (input.signal?.aborted) return null;
        const leaseOwner = randomUUID();
        const acquired = await getDatabase().insert(planCache).values({
          keyHmac,
          solverExecutableSha256: expectedSolver.solverExecutableSha256,
          protocolVersion: expectedSolver.protocolVersion,
          planSchemaVersion: expectedSolver.planSchemaVersion,
          publicResult: null,
          createdAt: dbClockNow(),
          updatedAt: dbClockNow(),
          expiresAt: dbClockNowPlusMs(PLAN_CACHE_TTL_MS),
          hitCount: 0,
          leaseOwner,
          leaseExpiresAt: dbClockNowPlusMs(leaseDuration),
        }).onConflictDoUpdate({
          target: planCache.keyHmac,
          set: {
            solverExecutableSha256: expectedSolver.solverExecutableSha256,
            protocolVersion: expectedSolver.protocolVersion,
            planSchemaVersion: expectedSolver.planSchemaVersion,
            publicResult: null,
            createdAt: dbClockNow(),
            updatedAt: dbClockNow(),
            expiresAt: dbClockNowPlusMs(PLAN_CACHE_TTL_MS),
            hitCount: 0,
            leaseOwner,
            leaseExpiresAt: dbClockNowPlusMs(leaseDuration),
          },
          setWhere: or(
            lte(planCache.expiresAt, dbClockNow()),
            and(
              isNull(planCache.publicResult),
              or(isNull(planCache.leaseExpiresAt), lte(planCache.leaseExpiresAt, dbClockNow())),
            ),
          ),
        }).returning({ leaseOwner: planCache.leaseOwner });
        if (acquired[0]?.leaseOwner === leaseOwner) {
          return { kind: "lease", keyHmac, leaseOwner, rotation: input.rotation, expectedSolver };
        }
        return null;
      },
    });
    if (!resolution) return { kind: "bypass" };
    if (input.signal?.aborted) {
      if (resolution.kind === "lease") {
        await releasePlanCacheLease(resolution);
      }
      return { kind: "bypass" };
    }
    return resolution;
  } catch {
    return { kind: "bypass" };
  }
}

type DatabaseTransaction = Parameters<Parameters<ReturnType<typeof getDatabase>["transaction"]>[0]>[0];

export async function completePlanCacheInTx(
  tx: DatabaseTransaction,
  lease: CacheLease,
  result: PublicPlanData,
  actualSolver?: (SolverObservation & { data_fingerprint?: string | null }) | null,
): Promise<boolean> {
  if (!actualSolver || !doesSolverMatchCacheLease(lease, actualSolver)) {
    await releasePlanCacheLeaseInTx(tx, lease);
    return false;
  }
  const rotationKey = lease.rotation || result.rotation?.profile || "";
  const sanitized = sanitizePublicPlanOutput(result, {
    rotationKey,
    diagnosticId: "cache-template",
    durationMs: 0,
  });
  if (!sanitized) {
    await releasePlanCacheLeaseInTx(tx, lease);
    return false;
  }
  const updated = await tx.update(planCache).set({
    publicResult: sanitized,
    updatedAt: dbClockNow(),
    expiresAt: dbClockNowPlusMs(PLAN_CACHE_TTL_MS),
    leaseOwner: null,
    leaseExpiresAt: null,
  }).where(and(
    eq(planCache.keyHmac, lease.keyHmac),
    eq(planCache.leaseOwner, lease.leaseOwner),
    isNull(planCache.publicResult),
    gt(planCache.leaseExpiresAt, dbClockNow()),
  )).returning({ keyHmac: planCache.keyHmac });
  return updated.length === 1;
}

export async function completePlanCache(
  lease: CacheLease,
  result: PublicPlanData,
  actualSolver?: (SolverObservation & { data_fingerprint?: string | null }) | null,
): Promise<boolean> {
  return completePlanCacheInTx(getDatabase() as unknown as DatabaseTransaction, lease, result, actualSolver);
}

export async function releasePlanCacheLeaseInTx(
  tx: DatabaseTransaction,
  lease: CacheLease,
): Promise<void> {
  await tx.delete(planCache).where(and(
    eq(planCache.keyHmac, lease.keyHmac),
    eq(planCache.leaseOwner, lease.leaseOwner),
    isNull(planCache.publicResult),
  ));
}

export async function releasePlanCacheLease(lease: CacheLease): Promise<void> {
  await releasePlanCacheLeaseInTx(getDatabase() as unknown as DatabaseTransaction, lease).catch(() => undefined);
}

export type PlanCacheReferenceWriteStatus =
  | "stored"
  | "consent_revoked"
  | "cache_missing"
  | "cache_invalidated";

export async function recordPlanCacheReferenceWithStatusInTx(
  tx: DatabaseTransaction,
  input: {
    cacheKeyHmac: string;
    expectedCacheVersion?: string;
    diagnosticId: string;
    userId?: string | null;
    expectedLeaseOwner?: string;
    requirePublished?: boolean;
  },
): Promise<PlanCacheReferenceWriteStatus> {
  const userId = input.userId ?? null;
  if (userId) {
    // Revocation takes the same account lock and evicts references inside its
    // transaction, so a late solve cannot recreate a user-owned cache entry.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${userId}))`);
    const [consent] = await tx.select({ revokedAt: policyConsent.revokedAt })
      .from(policyConsent)
      .where(and(
        eq(policyConsent.userId, userId),
        eq(policyConsent.termsVersion, TERMS_VERSION),
        eq(policyConsent.privacyVersion, PRIVACY_VERSION),
      ))
      .limit(1);
    if (consent?.revokedAt) return "consent_revoked";
  }
  const [lockedCache] = await tx.select({
    keyHmac: planCache.keyHmac,
    leaseOwner: planCache.leaseOwner,
    publicResult: planCache.publicResult,
    createdAt: planCache.createdAt,
    solverExecutableSha256: planCache.solverExecutableSha256,
    protocolVersion: planCache.protocolVersion,
    planSchemaVersion: planCache.planSchemaVersion,
    notExpired: sql<boolean>`(${planCache.expiresAt} > clock_timestamp())`,
  })
    .from(planCache)
    .where(eq(planCache.keyHmac, input.cacheKeyHmac))
    .for("update")
    .limit(1);
  if (!lockedCache) return "cache_missing";
  if (
    input.expectedLeaseOwner !== undefined
    && (lockedCache.leaseOwner !== input.expectedLeaseOwner || lockedCache.publicResult !== null)
  ) {
    return "cache_invalidated";
  }
  if (input.requirePublished && (lockedCache.publicResult === null || !lockedCache.notExpired)) {
    return "cache_invalidated";
  }
  if (
    input.expectedCacheVersion !== undefined
    && (lockedCache.publicResult === null || computePlanCacheVersion(lockedCache) !== input.expectedCacheVersion)
  ) {
    return "cache_invalidated";
  }
  await tx.insert(planCacheReference).values({
    id: randomUUID(),
    cacheKeyHmac: input.cacheKeyHmac,
    diagnosticId: input.diagnosticId,
    userId,
  }).onConflictDoNothing({ target: [planCacheReference.cacheKeyHmac, planCacheReference.diagnosticId] });
  return "stored";
}

export async function recordPlanCacheReferenceInTx(
  tx: DatabaseTransaction,
  input: {
    cacheKeyHmac: string;
    expectedCacheVersion?: string;
    diagnosticId: string;
    userId?: string | null;
    expectedLeaseOwner?: string;
    requirePublished?: boolean;
  },
): Promise<boolean> {
  return (await recordPlanCacheReferenceWithStatusInTx(tx, input)) === "stored";
}

export async function recordPlanCacheReferenceWithStatusBestEffort(input: {
  cacheKeyHmac: string;
  expectedCacheVersion?: string;
  diagnosticId: string;
  userId?: string | null;
  expectedLeaseOwner?: string;
  requirePublished?: boolean;
}): Promise<PlanCacheReferenceWriteStatus | "unavailable"> {
  try {
    return await getDatabase().transaction((tx) => recordPlanCacheReferenceWithStatusInTx(tx, input));
  } catch {
    console.error(JSON.stringify({ level: "error", event: "plan_cache_reference_write_failed", diagnosticId: input.diagnosticId }));
    return "unavailable";
  }
}

export async function recordPlanCacheReferenceBestEffort(input: {
  cacheKeyHmac: string;
  expectedCacheVersion?: string;
  diagnosticId: string;
  userId?: string | null;
  expectedLeaseOwner?: string;
  requirePublished?: boolean;
}): Promise<boolean> {
  return (await recordPlanCacheReferenceWithStatusBestEffort(input)) === "stored";
}

class PlanCacheInvalidatedRollbackError extends Error {
  constructor() {
    super("Plan cache invalidated during hit commit transaction.");
  }
}

export async function commitPlanCacheHitBestEffort(input: {
  cacheKeyHmac: string;
  expectedCacheVersion?: string;
  diagnosticId: string;
  cacheReferenceUserId: string | null;
  runRecord: PlanRunSummaryInput;
}): Promise<"committed" | "cache_invalidated" | "unavailable"> {
  if (!isBusinessDatabaseEnabled()) return "unavailable";
  try {
    return await getDatabase().transaction(async (tx): Promise<"committed"> => {
      const lockUserId = input.cacheReferenceUserId ?? input.runRecord.userId ?? null;
      if (lockUserId) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockUserId}))`);
      }
      const [lockedCache] = await tx.select({
        publicResult: planCache.publicResult,
        createdAt: planCache.createdAt,
        solverExecutableSha256: planCache.solverExecutableSha256,
        protocolVersion: planCache.protocolVersion,
        planSchemaVersion: planCache.planSchemaVersion,
        notExpired: sql<boolean>`(${planCache.expiresAt} > clock_timestamp())`,
      })
        .from(planCache)
        .where(eq(planCache.keyHmac, input.cacheKeyHmac))
        .for("update")
        .limit(1);
      if (!lockedCache || lockedCache.publicResult === null || !lockedCache.notExpired) {
        throw new PlanCacheInvalidatedRollbackError();
      }
      if (
        input.expectedCacheVersion !== undefined
        && computePlanCacheVersion(lockedCache) !== input.expectedCacheVersion
      ) {
        throw new PlanCacheInvalidatedRollbackError();
      }
      await recordPlanRunInTx(tx, input.runRecord);
      const refStatus = await recordPlanCacheReferenceWithStatusInTx(tx, {
        cacheKeyHmac: input.cacheKeyHmac,
        expectedCacheVersion: input.expectedCacheVersion,
        diagnosticId: input.diagnosticId,
        userId: input.cacheReferenceUserId,
        requirePublished: true,
      });
      if (refStatus === "consent_revoked") {
        await evictPlanCacheKeysInTx(tx, [input.cacheKeyHmac]);
      } else if (refStatus === "cache_missing" || refStatus === "cache_invalidated") {
        // 必须在事务内抛出触发回滚，避免已插入的 plan_run 变成孤立成功记录。
        throw new PlanCacheInvalidatedRollbackError();
      }
      return "committed";
    });
  } catch (error) {
    if (error instanceof PlanCacheInvalidatedRollbackError) {
      return "cache_invalidated";
    }
    console.error(JSON.stringify({ level: "error", event: "plan_cache_hit_commit_failed", diagnosticId: input.diagnosticId }));
    return "unavailable";
  }
}

export async function userPlanCacheKeys(userId: string): Promise<string[]> {
  const rows = await getDatabase().selectDistinct({ key: planCacheReference.cacheKeyHmac }).from(planCacheReference).where(eq(planCacheReference.userId, userId));
  return rows.map((row) => row.key);
}

export async function evictPlanCacheKeysInTx(tx: DatabaseTransaction, keys: string[]): Promise<void> {
  if (!keys.length) return;
  await tx.delete(planCache).where(inArray(planCache.keyHmac, keys));
}

export async function evictPlanCacheKeys(keys: string[]): Promise<void> {
  await evictPlanCacheKeysInTx(getDatabase() as unknown as DatabaseTransaction, keys);
}

export async function evictUserPlanCaches(userId: string): Promise<void> {
  await evictPlanCacheKeys(await userPlanCacheKeys(userId));
}

export async function evictSklandPlanCaches(userId: string): Promise<void> {
  if (!isBusinessDatabaseEnabled()) return;
  const rows = await getDatabase().selectDistinct({ key: planCacheReference.cacheKeyHmac })
    .from(planCacheReference)
    .innerJoin(planRun, eq(planRun.diagnosticId, planCacheReference.diagnosticId))
    .where(and(eq(planCacheReference.userId, userId), eq(planRun.sourceType, "skland")));
  // A shared entry is cheap to rebuild; deleting it also removes all references.
  // Do not leave a copy of the deleted account's derived result in the cache.
  await evictPlanCacheKeys(rows.map((row) => row.key));
}
