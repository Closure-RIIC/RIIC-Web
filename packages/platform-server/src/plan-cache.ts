import { createHash, randomUUID } from "node:crypto";

import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";

import { PRIVACY_VERSION, TERMS_VERSION } from "@riic/arknights-domain/legal-policy";
import type { BaseBlueprint, OperBoxEntry, PublicPlanData, SolverObservation } from "@riic/arknights-domain/types";
import { isBusinessDatabaseEnabled, isPlanCacheEnabled, PLAN_CACHE_TTL_MS, planCacheHmacKey } from "./business-config";
import { recordPlanRunInTx, type PlanRunSummaryInput } from "./business-records";
import { getDatabase } from "./db";
import { planCache, planCacheReference, planRun, policyConsent } from "./db/schema";
import { HTTP_CONTRACT_NAMESPACE, PUBLIC_PLAN_PROJECTION_VERSION, stablePlanCacheHmac } from "./plan-cache-key";
import { normalizeSolverOperbox } from "./plan-solver-input";
import { waitForPlanCache } from "./plan-cache-wait";
import { sanitizePublicPlanOutput } from "./public-plan";
import { planCacheLeaseDurationMs } from "./solver-timeout";

export const HTTP_CACHE_PROTOCOL_VERSION = 2 as const;
export const HTTP_CACHE_PLAN_SCHEMA_VERSION = 100 as const;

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
  if (solver.protocol_version !== HTTP_CACHE_PROTOCOL_VERSION) {
    return false;
  }
  if (solver.plan_schema_version !== HTTP_CACHE_PLAN_SCHEMA_VERSION) {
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
  if (!lease.expectedSolver) return false;
  const expected = lease.expectedSolver as Partial<NonNullable<CacheLease["expectedSolver"]>>;
  if (
    typeof expected.solverExecutableSha256 !== "string"
    || !/^[0-9a-f]{64}$/.test(expected.solverExecutableSha256)
    || expected.protocolVersion !== HTTP_CACHE_PROTOCOL_VERSION
    || expected.planSchemaVersion !== HTTP_CACHE_PLAN_SCHEMA_VERSION
    || typeof expected.dataFingerprint !== "string"
    || expected.dataFingerprint.trim().length === 0
  ) {
    return false;
  }
  return (
    actualSolver.solver_executable_sha256 === expected.solverExecutableSha256
    && actualSolver.protocol_version === expected.protocolVersion
    && actualSolver.plan_schema_version === expected.planSchemaVersion
    && actualSolver.data_fingerprint.trim() === expected.dataFingerprint.trim()
  );
}

export function createPlanCacheKey(input: PlanCacheKeyInput): string | null {
  if (!isPlanCacheEnabled()) return null;
  // Skland shares only solver results for the same complete input. Ownership is
  // recorded per request; credentials never belong in shared public results.
  if (!hasCompleteCacheSolverIdentity(input.solver)) {
    return null;
  }
  const dataFingerprint = input.solver.data_fingerprint.trim();
  if (input.dataFingerprint !== undefined) {
    const explicitFingerprint = typeof input.dataFingerprint === "string" ? input.dataFingerprint.trim() : "";
    if (!explicitFingerprint || explicitFingerprint !== dataFingerprint) {
      return null;
    }
  }
  const sha = input.solver.solver_executable_sha256;
  const protocol = input.solver.protocol_version;
  const schema = input.solver.plan_schema_version;
  const cacheRotation = input.rotation === "auto_24_24" ? "auto" : input.rotation;
  return stablePlanCacheHmac(planCacheHmacKey(), {
    layout: input.layout,
    operbox: normalizeSolverOperbox(input.operbox),
    sourceType: input.sourceType,
    sourceName: input.sourceName,
    rotation: cacheRotation,
    fiammettaEnable: input.fiammettaEnable,
    supportCombinationsEnable: input.supportCombinationsEnable === true,
    dataFingerprint,
    publicProjectionVersion: PUBLIC_PLAN_PROJECTION_VERSION,
    contractNamespace: HTTP_CONTRACT_NAMESPACE,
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
    eq(planCache.protocolVersion, HTTP_CACHE_PROTOCOL_VERSION),
    eq(planCache.planSchemaVersion, HTTP_CACHE_PLAN_SCHEMA_VERSION),
    gt(planCache.expiresAt, dbClockNow()),
  )).limit(1);
  if (!row) return { hit: null, leased: false };
  if (
    row.protocolVersion !== HTTP_CACHE_PROTOCOL_VERSION
    || row.planSchemaVersion !== HTTP_CACHE_PLAN_SCHEMA_VERSION
  ) {
    return { hit: null, leased: false };
  }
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
            sql`${planCache.protocolVersion} <> ${HTTP_CACHE_PROTOCOL_VERSION}`,
            sql`${planCache.planSchemaVersion} <> ${HTTP_CACHE_PLAN_SCHEMA_VERSION}`,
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
  const rotationKey = lease.rotation || result.schedule?.profile_key || "";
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
    eq(planCache.protocolVersion, HTTP_CACHE_PROTOCOL_VERSION),
    eq(planCache.planSchemaVersion, HTTP_CACHE_PLAN_SCHEMA_VERSION),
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
    eq(planCache.protocolVersion, HTTP_CACHE_PROTOCOL_VERSION),
    eq(planCache.planSchemaVersion, HTTP_CACHE_PLAN_SCHEMA_VERSION),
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

async function ensureConsentAndAccountLockInTx(
  tx: DatabaseTransaction,
  userId: string | null | undefined,
): Promise<"ok" | "consent_revoked"> {
  if (!userId) return "ok";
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
  return consent?.revokedAt ? "consent_revoked" : "ok";
}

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
  if ((await ensureConsentAndAccountLockInTx(tx, userId)) === "consent_revoked") {
    return "consent_revoked";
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
  if (
    input.requirePublished
    && (
      lockedCache.publicResult === null
      || !lockedCache.notExpired
      || lockedCache.protocolVersion !== HTTP_CACHE_PROTOCOL_VERSION
      || lockedCache.planSchemaVersion !== HTTP_CACHE_PLAN_SCHEMA_VERSION
    )
  ) {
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

export class PlanCachePublishRollbackError extends Error {
  readonly refStatus: Exclude<PlanCacheReferenceWriteStatus, "stored">;

  constructor(refStatus: Exclude<PlanCacheReferenceWriteStatus, "stored">) {
    super(`Plan cache publish rolled back because reference write returned ${refStatus}.`);
    this.refStatus = refStatus;
  }
}

/**
 * 同事务先完成缓存发布（completePlanCacheInTx），仅在成功发布后按已发布态写入引用；
 * 引用写入未返回 "stored" 时强制抛出异常触发（子）事务回滚，保证绝不提交无引用的已发布缓存。
 */
export async function publishPlanCacheAndRecordReferenceInTx(
  tx: DatabaseTransaction,
  input: {
    lease: CacheLease;
    diagnosticId: string;
    cacheReferenceUserId: string | null;
    result: PublicPlanData;
    actualSolver?: (SolverObservation & { data_fingerprint?: string | null }) | null;
  },
): Promise<{ status: "stored" } | { status: "lease_rejected" } | { status: "reference_failed"; refStatus: Exclude<PlanCacheReferenceWriteStatus, "stored"> }> {
  if (!doesSolverMatchCacheLease(input.lease, input.actualSolver)) {
    await releasePlanCacheLeaseInTx(tx, input.lease);
    return { status: "lease_rejected" };
  }
  // 统一锁序：先取账户锁并验证同意状态，再锁定 plan_cache 行，消除与 revokeAccountDataConsent 的交叉死锁。
  if ((await ensureConsentAndAccountLockInTx(tx, input.cacheReferenceUserId)) === "consent_revoked") {
    await releasePlanCacheLeaseInTx(tx, input.lease);
    return { status: "reference_failed", refStatus: "consent_revoked" };
  }
  try {
    const outcome = await tx.transaction(async (publishTx) => {
      const published = await completePlanCacheInTx(
        publishTx,
        input.lease,
        input.result,
        input.actualSolver,
      );
      if (!published) {
        return "lease_rejected" as const;
      }
      const refStatus = await recordPlanCacheReferenceWithStatusInTx(publishTx, {
        cacheKeyHmac: input.lease.keyHmac,
        diagnosticId: input.diagnosticId,
        userId: input.cacheReferenceUserId,
        requirePublished: true,
      });
      if (refStatus !== "stored") {
        throw new PlanCachePublishRollbackError(refStatus);
      }
      return "stored" as const;
    });
    if (outcome === "lease_rejected") {
      // 同 owner 租约刚过期时按 key+owner+version 显式释放自身失效租约，绝不碰替代 owner。
      await releasePlanCacheLeaseInTx(tx, input.lease);
    }
    return { status: outcome };
  } catch (error) {
    if (error instanceof PlanCachePublishRollbackError) {
      await releasePlanCacheLeaseInTx(tx, input.lease);
      return { status: "reference_failed", refStatus: error.refStatus };
    }
    throw error;
  }
}

export async function publishPlanCacheWithReferenceBestEffort(input: {
  lease: CacheLease;
  diagnosticId: string;
  cacheReferenceUserId: string | null;
  result: PublicPlanData;
  actualSolver?: (SolverObservation & { data_fingerprint?: string | null }) | null;
}): Promise<{ stored: boolean; refStatus?: PlanCacheReferenceWriteStatus }> {
  if (!isBusinessDatabaseEnabled()) {
    return { stored: false };
  }
  if (!doesSolverMatchCacheLease(input.lease, input.actualSolver)) {
    await releasePlanCacheLease(input.lease);
    return { stored: false };
  }
  try {
    return await getDatabase().transaction(async (tx) => {
      if ((await ensureConsentAndAccountLockInTx(tx, input.cacheReferenceUserId)) === "consent_revoked") {
        await releasePlanCacheLeaseInTx(tx, input.lease);
        return { stored: false, refStatus: "consent_revoked" as const };
      }
      const published = await completePlanCacheInTx(tx, input.lease, input.result, input.actualSolver);
      if (!published) {
        await releasePlanCacheLeaseInTx(tx, input.lease);
        return { stored: false };
      }
      const refStatus = await recordPlanCacheReferenceWithStatusInTx(tx, {
        cacheKeyHmac: input.lease.keyHmac,
        diagnosticId: input.diagnosticId,
        userId: input.cacheReferenceUserId,
        requirePublished: true,
      });
      if (refStatus !== "stored") {
        throw new PlanCachePublishRollbackError(refStatus);
      }
      return { stored: true, refStatus: "stored" as const };
    });
  } catch (error) {
    if (error instanceof PlanCachePublishRollbackError) {
      await releasePlanCacheLease(input.lease);
      return { stored: false, refStatus: error.refStatus };
    }
    await releasePlanCacheLease(input.lease);
    return { stored: false };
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
      if (
        !lockedCache
        || lockedCache.publicResult === null
        || !lockedCache.notExpired
        || lockedCache.protocolVersion !== HTTP_CACHE_PROTOCOL_VERSION
        || lockedCache.planSchemaVersion !== HTTP_CACHE_PLAN_SCHEMA_VERSION
      ) {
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
