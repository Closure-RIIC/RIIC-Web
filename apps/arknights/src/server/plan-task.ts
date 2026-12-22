import { createHmac, randomUUID } from "node:crypto";
import { hostname } from "node:os";

import { and, count, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Notification, PoolClient } from "pg";

import { PRIVACY_VERSION, TERMS_VERSION } from "@riic/arknights-domain/legal-policy";
import type {
  AppErrorCode,
  BaseBlueprint,
  OperBoxEntry,
  PublicPlanData,
  ResultStatus,
  SavedPlanCalculationContext,
} from "@riic/arknights-domain/types";

import {
  isAppErrorCode,
  MAX_CONCURRENT_AUTHENTICATED_PLAN_ADMISSIONS,
  MAX_CONCURRENT_NEW_ACCOUNT_PLAN_ADMISSIONS,
  MAX_CONCURRENT_PLAN_ACCOUNTS_PER_IP,
  MAX_PLAN_STARTS_PER_ACCOUNT,
  MAX_PLAN_STARTS_PER_IP,
  PLAN_START_WINDOW_MS,
  PublicApiError,
  type PlanAccountAdmissionClass,
} from "@riic/platform-server/api-contract";
import { BUSINESS_DATA_TTL_MS, workspaceMasterKeys } from "@riic/platform-server/business-config";
import type { PlanRunSummaryInput } from "@riic/platform-server/business-records";
import { getDatabase, getDatabasePool } from "@riic/platform-server/db";
import { planCache, planRun, planTask, planWorkerHeartbeat, policyConsent } from "@riic/platform-server/db/schema";
import {
  HTTP_CACHE_PLAN_SCHEMA_VERSION,
  HTTP_CACHE_PROTOCOL_VERSION,
  computePlanCacheVersion,
  doesSolverMatchCacheLease,
  evictPlanCacheKeysInTx,
  publishPlanCacheAndRecordReferenceInTx,
  recordPlanCacheReferenceWithStatusInTx,
  releasePlanCacheLeaseInTx,
  type PlanCacheSolverBinding,
} from "@riic/platform-server/plan-cache";
import { classifyStoredSavedPlanResult, sanitizePublicPlanOutput } from "@riic/platform-server/public-plan";
import {
  decryptPlanTaskPayload,
  encryptPlanTaskPayload,
  type PlanTaskEnvelope,
} from "@riic/platform-server/workspace-crypto";

export type PlanTaskStatus = "buffered" | "pending" | "running" | "done" | "failed" | "cancelled";

export type PlanTaskPayload = {
  layout: BaseBlueprint;
  operbox: OperBoxEntry[];
  sourceName: string | null;
  sourceType: "sample" | "maa" | "skland";
  /** 换班方式的字符串形式：named profile、auto / auto_16_8 或 custom_zb_16_8 一类的编码。 */
  rotation: string;
  fiammettaEnable: boolean;
  /** 受控组合主动补挂件；旧任务没有该字段时按关闭处理。 */
  supportCombinationsEnable?: boolean;
  layoutTemplate: string;
  roomCount: number;
  operatorCount: number;
  dataOwnerTag: string | null;
  calculationContext: SavedPlanCalculationContext;
  operboxContentHmac: string | null;
  operboxHmacKeyVersion: string | null;
  cacheReferenceUserId: string | null;
};

export type PlanTaskRow = {
  id: string;
  userId: string;
  status: PlanTaskStatus;
  result: PublicPlanData | null;
  resultStatus: ResultStatus;
  error: string | null;
  errorCode: AppErrorCode | null;
  diagnosticId: string | null;
  attempts: number;
  createdAt: Date;
  startedAt: Date | null;
  solverStartedAt: Date | null;
  solverFinishedAt: Date | null;
  executionSource: "cache" | "solver" | null;
  finishedAt: Date | null;
  expiresAt: Date;
};

export type ClaimedPlanTask = PlanTaskRow & {
  payload: PlanTaskPayload;
  leaseOwner: string;
};

export const PLAN_TASK_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_BUFFERED_PLAN_TASKS = 2_000;
export const PLAN_TASK_ETA_PER_TASK_SECONDS = 3;
export const PLAN_TASK_MAX_ATTEMPTS = 3;
export const PLAN_TASK_WORKER_CONCURRENCY = 4;
export const PLAN_WORKER_HEARTBEAT_MAX_AGE_MS = 20_000;
export const PLAN_TASK_LEASE_TTL_MS = 30_000;
export const PLAN_TASK_LEASE_RENEW_INTERVAL_MS = 5_000;

const ACTIVE_STATUSES: PlanTaskStatus[] = ["pending", "running"];
const RESERVED_STATUSES: PlanTaskStatus[] = ["buffered", ...ACTIVE_STATUSES];
const PLAN_TASK_NOTIFY_CHANNEL = "plan_task_available";
const WORKER_HEARTBEAT_RETENTION_MS = 60 * 60 * 1000;

export function createWorkerInstanceId(): string {
  return `${hostname()}:${process.pid}:${randomUUID()}`;
}

const DEFAULT_WORKER_ID = createWorkerInstanceId();

let cachedWorkerEstimate: {
  expiresAt: number;
  value: { solverLanes: number; inFlight: number; serviceTimeEwmaMs: number | null } | null;
} | null = null;

const publicPlanTaskColumns = {
  id: planTask.id,
  userId: planTask.userId,
  status: planTask.status,
  result: planTask.result,
  error: planTask.error,
  attempts: planTask.attempts,
  createdAt: planTask.createdAt,
  startedAt: planTask.startedAt,
  solverStartedAt: planTask.solverStartedAt,
  solverFinishedAt: planTask.solverFinishedAt,
  executionSource: planTask.executionSource,
  finishedAt: planTask.finishedAt,
  expiresAt: planTask.expiresAt,
};

export const PLAN_TASK_FAILURE_META_VERSION = 1 as const;
const SAFE_DIAGNOSTIC_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export type StoredPlanTaskFailureMeta = {
  __taskFailureMeta: typeof PLAN_TASK_FAILURE_META_VERSION;
  errorCode: AppErrorCode;
  diagnosticId?: string;
};

export function encodePlanTaskFailureMeta(input: {
  errorCode?: unknown;
  diagnosticId?: unknown;
}): StoredPlanTaskFailureMeta | null {
  if (!isAppErrorCode(input.errorCode)) return null;
  const diagnosticId = typeof input.diagnosticId === "string" && SAFE_DIAGNOSTIC_ID_RE.test(input.diagnosticId)
    ? input.diagnosticId
    : undefined;
  return {
    __taskFailureMeta: PLAN_TASK_FAILURE_META_VERSION,
    errorCode: input.errorCode,
    ...(diagnosticId !== undefined ? { diagnosticId } : {}),
  };
}

export function decodePlanTaskFailureMeta(value: unknown): {
  errorCode: AppErrorCode;
  diagnosticId?: string;
} | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.__taskFailureMeta !== PLAN_TASK_FAILURE_META_VERSION) return undefined;
  if (!isAppErrorCode(record.errorCode)) return undefined;
  if (record.diagnosticId !== undefined) {
    if (typeof record.diagnosticId !== "string" || !SAFE_DIAGNOSTIC_ID_RE.test(record.diagnosticId)) {
      return undefined;
    }
    return { errorCode: record.errorCode, diagnosticId: record.diagnosticId };
  }
  return { errorCode: record.errorCode };
}

export type PublicPlanTaskRecord = {
  [Key in keyof typeof publicPlanTaskColumns]: typeof planTask.$inferSelect[Key];
};

export function mapPlanTaskRow(row: PublicPlanTaskRecord): PlanTaskRow {
  const status = row.status as PlanTaskStatus;
  let result: PublicPlanData | null = null;
  let resultStatus: ResultStatus = "none";
  let errorCode: AppErrorCode | null = null;
  let diagnosticId: string | null = null;

  if (status === "done") {
    if (row.result != null) {
      const classified = classifyStoredSavedPlanResult(row.result);
      if (classified.kind === "valid") {
        result = classified.result;
        resultStatus = "ready";
      } else if (classified.kind === "legacy_retired") {
        result = null;
        resultStatus = "legacy_recalculation_required";
      }
    }
  } else if (status === "failed") {
    const failureMeta = decodePlanTaskFailureMeta(row.result);
    if (failureMeta) {
      errorCode = failureMeta.errorCode;
      diagnosticId = failureMeta.diagnosticId ?? null;
    }
  }

  return {
    id: row.id,
    userId: row.userId,
    status,
    result,
    resultStatus,
    error: row.error,
    errorCode,
    diagnosticId,
    attempts: row.attempts,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    solverStartedAt: row.solverStartedAt,
    solverFinishedAt: row.solverFinishedAt,
    executionSource: row.executionSource === "cache" || row.executionSource === "solver" ? row.executionSource : null,
    finishedAt: row.finishedAt,
    expiresAt: row.expiresAt,
  };
}

function dbNow() {
  return sql`now()`;
}

function dbClockNow() {
  return sql`clock_timestamp()`;
}

function dbClockNowPlusMs(ms: number) {
  const safeMs = Math.trunc(ms);
  return sql`clock_timestamp() + (${safeMs}::bigint * interval '1 millisecond')`;
}

function dbNowPlusMs(ms: number) {
  const safeMs = Math.trunc(ms);
  return sql`now() + (${safeMs}::bigint * interval '1 millisecond')`;
}

function dbNowMinusMs(ms: number) {
  const safeMs = Math.trunc(ms);
  return sql`now() - (${safeMs}::bigint * interval '1 millisecond')`;
}

function hasActiveLeaseCondition() {
  return and(
    eq(planTask.status, "running"),
    gt(planTask.leaseExpiresAt, dbClockNow()),
  );
}

function staleOrUnleasedCondition() {
  return or(
    isNull(planTask.leaseExpiresAt),
    lte(planTask.leaseExpiresAt, dbClockNow()),
  );
}

function encryptedEnvelope(row: typeof planTask.$inferSelect): PlanTaskEnvelope {
  if (
    !row.encryptedPayload
    || !row.payloadIv
    || !row.wrappedDataKey
    || !row.wrappedKeyIv
    || !row.keyVersion
    || row.schemaVersion === null
  ) {
    throw new Error("Active plan task is missing its encrypted payload envelope.");
  }
  return {
    encryptedPayload: row.encryptedPayload,
    payloadIv: row.payloadIv,
    wrappedDataKey: row.wrappedDataKey,
    wrappedKeyIv: row.wrappedKeyIv,
    keyVersion: row.keyVersion,
    schemaVersion: row.schemaVersion,
  };
}

function parsePlanTaskPayload(value: string): PlanTaskPayload {
  const parsed = JSON.parse(value) as Partial<PlanTaskPayload> | null;
  if (
    !parsed
    || typeof parsed !== "object"
    || !parsed.layout
    || typeof parsed.layout !== "object"
    || !Array.isArray(parsed.operbox)
    || !parsed.calculationContext
    || typeof parsed.calculationContext !== "object"
    || !["sample", "maa", "skland"].includes(parsed.sourceType ?? "")
    || typeof parsed.rotation !== "string"
    || typeof parsed.fiammettaEnable !== "boolean"
    || (parsed.supportCombinationsEnable !== undefined && typeof parsed.supportCombinationsEnable !== "boolean")
    || typeof parsed.layoutTemplate !== "string"
    || typeof parsed.roomCount !== "number"
    || typeof parsed.operatorCount !== "number"
  ) {
    throw new Error("Plan task payload does not match the supported schema.");
  }
  return parsed as PlanTaskPayload;
}

function clearedPayloadColumns() {
  return {
    encryptedPayload: null,
    payloadIv: null,
    wrappedDataKey: null,
    wrappedKeyIv: null,
    keyVersion: null,
    schemaVersion: null,
  };
}

function expiredAtOrBeforeNow() {
  return sql`${planTask.expiresAt} <= now()`;
}

export function planTaskIpHmac(ip: string, key: Buffer): string {
  return createHmac("sha256", key)
    .update("arknights-infra-plan-task-ip-v1\0", "utf8")
    .update(ip, "utf8")
    .digest("hex");
}

export function planTaskAdmissionStatus(input: {
  activeTotal: number;
  activeNewAccounts: number;
  accountClass: PlanAccountAdmissionClass;
}): "buffered" | "pending" {
  return input.activeTotal >= MAX_CONCURRENT_AUTHENTICATED_PLAN_ADMISSIONS
    || (
      input.accountClass === "new"
      && input.activeNewAccounts >= MAX_CONCURRENT_NEW_ACCOUNT_PLAN_ADMISSIONS
    )
    ? "buffered"
    : "pending";
}

export function planTaskEtaSeconds(queuePosition: number, worker?: {
  solverLanes?: number | null;
  inFlight?: number | null;
  serviceTimeEwmaMs?: number | null;
}): number {
  const lanes = Math.max(1, Math.trunc(worker?.solverLanes ?? PLAN_TASK_WORKER_CONCURRENCY));
  const inFlight = Math.max(0, Math.trunc(worker?.inFlight ?? 0));
  const serviceSeconds = Math.max(1, Math.ceil((worker?.serviceTimeEwmaMs ?? PLAN_TASK_ETA_PER_TASK_SECONDS * 1_000) / 1_000));
  return Math.ceil((Math.max(1, queuePosition) + inFlight) / lanes) * serviceSeconds;
}

export async function currentPlanTaskEtaSeconds(queuePosition: number, includeInFlight = true): Promise<number> {
  const now = Date.now();
  let aggregate = cachedWorkerEstimate?.expiresAt && cachedWorkerEstimate.expiresAt > now
    ? cachedWorkerEstimate.value
    : null;
  if (!cachedWorkerEstimate || cachedWorkerEstimate.expiresAt <= now) {
    const expectedReleaseSha = process.env.APP_RELEASE_SHA?.trim() ?? "";
    const releaseFilter = /^[0-9a-f]{40}$/.test(expectedReleaseSha)
      ? eq(planWorkerHeartbeat.releaseSha, expectedReleaseSha)
      : undefined;
    const rows = await getDatabase().select({
      solverLanes: planWorkerHeartbeat.solverLanes,
      inFlight: planWorkerHeartbeat.inFlight,
      serviceTimeEwmaMs: planWorkerHeartbeat.serviceTimeEwmaMs,
    }).from(planWorkerHeartbeat).where(and(
      gt(planWorkerHeartbeat.heartbeatAt, dbNowMinusMs(PLAN_WORKER_HEARTBEAT_MAX_AGE_MS)),
      releaseFilter,
    ));
    if (rows.length > 0) {
      const ewmaSamples = rows
        .map((row) => row.serviceTimeEwmaMs)
        .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
      aggregate = {
        solverLanes: rows.reduce((sum, row) => sum + Math.max(1, row.solverLanes), 0),
        inFlight: rows.reduce((sum, row) => sum + Math.max(0, row.inFlight), 0),
        serviceTimeEwmaMs: ewmaSamples.length > 0
          ? Math.round(ewmaSamples.reduce((sum, value) => sum + value, 0) / ewmaSamples.length)
          : null,
      };
    } else {
      aggregate = null;
    }
    cachedWorkerEstimate = { expiresAt: now + 5_000, value: aggregate };
  }
  if (!aggregate) {
    return planTaskEtaSeconds(queuePosition);
  }
  return planTaskEtaSeconds(queuePosition, {
    solverLanes: aggregate.solverLanes,
    inFlight: includeInFlight ? aggregate.inFlight : 0,
    serviceTimeEwmaMs: aggregate.serviceTimeEwmaMs,
  });
}

export function planTaskBufferIsFull(bufferedCount: number): boolean {
  return bufferedCount >= MAX_BUFFERED_PLAN_TASKS;
}

function startWindowRetryAfter(oldest: Date | null, dbCurrentMs: number): number {
  if (!oldest) return 1;
  return Math.max(1, Math.ceil((oldest.getTime() + PLAN_START_WINDOW_MS - dbCurrentMs) / 1_000));
}

export async function createPlanTask(input: {
  userId: string;
  accountClass: PlanAccountAdmissionClass;
  requestIpHmac: string;
  payload: PlanTaskPayload;
}): Promise<PlanTaskRow> {
  const taskId = randomUUID();
  const { activeVersion, keys } = workspaceMasterKeys();
  const activeKey = keys.get(activeVersion);
  if (!activeKey) throw new Error("Active workspace key is unavailable.");
  const envelope = encryptPlanTaskPayload({
    userId: input.userId,
    taskId,
    plaintext: JSON.stringify(input.payload),
    activeVersion,
    masterKey: activeKey,
  });

  const transactionStartedAt = performance.now();
  let lockWaitMs = 0;
  return getDatabase().transaction(async (tx) => {
    const lockStartedAt = performance.now();
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('plan-task-admission-v1'))`);
    lockWaitMs = performance.now() - lockStartedAt;
    const nowRow = await tx.execute<{ now_ms: string }>(sql`select (extract(epoch from now()) * 1000)::bigint::text as now_ms`);
    const dbCurrentMs = Number(nowRow.rows[0]?.now_ms ?? Date.now());

    // 仅释放该账号已过期且未持有效租约的旧保留行；租约仍有效的 running 行严禁被覆盖或强杀。
    await tx.update(planTask).set({
      status: "failed",
      result: encodePlanTaskFailureMeta({ errorCode: "AIC-PLAN-3003" }),
      error: "任务已过期，请重新提交。",
      finishedAt: dbNow(),
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      ...clearedPayloadColumns(),
    }).where(and(
      eq(planTask.userId, input.userId),
      inArray(planTask.status, RESERVED_STATUSES),
      expiredAtOrBeforeNow(),
      or(
        sql`${planTask.status} <> 'running'`,
        staleOrUnleasedCondition(),
      ),
    ));

    const active = and(
      inArray(planTask.status, ACTIVE_STATUSES),
      or(gt(planTask.expiresAt, dbNow()), hasActiveLeaseCondition()),
    );
    const reserved = and(
      inArray(planTask.status, RESERVED_STATUSES),
      or(gt(planTask.expiresAt, dbNow()), hasActiveLeaseCondition()),
    );
    const [existing] = await tx.select({ id: planTask.id }).from(planTask).where(and(
      reserved,
      eq(planTask.userId, input.userId),
    )).limit(1);
    if (existing) throw new PublicApiError("AIC-PLAN-3005");

    const [activeCounts] = await tx.select({
      total: count(),
      newAccounts: sql<number>`count(*) filter (where ${planTask.accountClass} = 'new')`.mapWith(Number),
      ip: sql<number>`count(*) filter (where ${planTask.requestIpHmac} = ${input.requestIpHmac})`.mapWith(Number),
    }).from(planTask).where(active);
    const accountMatch = eq(planTask.userId, input.userId);
    const ipMatch = eq(planTask.requestIpHmac, input.requestIpHmac);
    const [starts] = await tx.select({
      account: sql<number>`count(*) filter (where ${accountMatch})`.mapWith(Number),
      ip: sql<number>`count(*) filter (where ${ipMatch})`.mapWith(Number),
      accountOldest: sql<Date | null>`min(${planTask.createdAt}) filter (where ${accountMatch})`.mapWith(planTask.createdAt),
      ipOldest: sql<Date | null>`min(${planTask.createdAt}) filter (where ${ipMatch})`.mapWith(planTask.createdAt),
    }).from(planTask).where(and(
      or(accountMatch, ipMatch),
      gte(planTask.createdAt, dbNowMinusMs(PLAN_START_WINDOW_MS)),
    ));

    if ((activeCounts?.ip ?? 0) >= MAX_CONCURRENT_PLAN_ACCOUNTS_PER_IP) {
      throw new PublicApiError("AIC-PLAN-3007", { retryAfter: 5 });
    }
    if ((starts?.account ?? 0) >= MAX_PLAN_STARTS_PER_ACCOUNT) {
      throw new PublicApiError("AIC-PLAN-3006", {
        retryAfter: startWindowRetryAfter(starts?.accountOldest ?? null, dbCurrentMs),
      });
    }
    if ((starts?.ip ?? 0) >= MAX_PLAN_STARTS_PER_IP) {
      throw new PublicApiError("AIC-PLAN-3007", {
        retryAfter: startWindowRetryAfter(starts?.ipOldest ?? null, dbCurrentMs),
      });
    }

    const status = planTaskAdmissionStatus({
      activeTotal: activeCounts?.total ?? 0,
      activeNewAccounts: activeCounts?.newAccounts ?? 0,
      accountClass: input.accountClass,
    });
    if (status === "buffered") {
      const [bufferedCount] = await tx.select({ value: count() }).from(planTask).where(and(
        eq(planTask.status, "buffered"),
        gt(planTask.expiresAt, dbNow()),
      ));
      if (planTaskBufferIsFull(bufferedCount?.value ?? 0)) {
        throw new PublicApiError("AIC-PLAN-3008", { retryAfter: 30 });
      }
    }

    const [inserted] = await tx.insert(planTask).values({
      id: taskId,
      userId: input.userId,
      accountClass: input.accountClass,
      requestIpHmac: input.requestIpHmac,
      status,
      ...envelope,
      attempts: 0,
      createdAt: dbNow(),
      expiresAt: dbNowPlusMs(PLAN_TASK_TTL_MS),
    }).returning();
    if (!inserted) throw new Error("Plan task insert did not return a row.");
    if (status === "pending") await tx.execute(sql`select pg_notify(${PLAN_TASK_NOTIFY_CHANNEL}, ${taskId})`);
    return mapPlanTaskRow(inserted);
  }).finally(() => {
    const transactionMs = performance.now() - transactionStartedAt;
    if (transactionMs >= 100 || lockWaitMs >= 100) {
      console.log(JSON.stringify({
        level: "info",
        event: "plan_task_admission_slow",
        lockWaitMs: Math.round(lockWaitMs),
        transactionMs: Math.round(transactionMs),
      }));
    }
  });
}

export async function getPlanTask(id: string): Promise<PlanTaskRow | null> {
  const [row] = await getDatabase().select(publicPlanTaskColumns).from(planTask).where(and(
    eq(planTask.id, id),
    or(gt(planTask.expiresAt, dbNow()), hasActiveLeaseCondition()),
  )).limit(1);
  return row ? mapPlanTaskRow(row) : null;
}

async function claimPendingPlanTask(
  workerId: string,
  leaseTtlMs = PLAN_TASK_LEASE_TTL_MS,
): Promise<typeof planTask.$inferSelect | null> {
  const safeLeaseTtlMs = Math.max(1_000, Math.trunc(leaseTtlMs));
  return getDatabase().transaction(async (tx) => {
    const result = await tx.execute<{ id: string }>(sql`
      UPDATE ${planTask}
      SET status = 'running',
          started_at = clock_timestamp(),
          attempts = attempts + 1,
          lease_owner = ${workerId},
          lease_expires_at = clock_timestamp() + (${safeLeaseTtlMs}::bigint * interval '1 millisecond'),
          heartbeat_at = clock_timestamp()
      WHERE id = (
        SELECT id FROM ${planTask}
        WHERE status = 'pending' AND expires_at > clock_timestamp() AND attempts < ${PLAN_TASK_MAX_ATTEMPTS}
        ORDER BY created_at, id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id
    `);
    const claimedId = result.rows[0]?.id;
    if (!claimedId) return null;
    const [claimed] = await tx.select().from(planTask).where(eq(planTask.id, claimedId)).limit(1);
    return claimed ?? null;
  });
}

async function promoteBufferedPlanTask(options: { nonBlocking?: boolean } = {}): Promise<boolean> {
  const [waiting] = await getDatabase().select({ id: planTask.id }).from(planTask).where(and(
    eq(planTask.status, "buffered"),
    gt(planTask.expiresAt, dbNow()),
  )).limit(1);
  if (!waiting) return false;

  return getDatabase().transaction(async (tx) => {
    if (options.nonBlocking) {
      const lockRow = await tx.execute<{ acquired: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtext('plan-task-admission-v1')) as acquired`,
      );
      if (!lockRow.rows[0]?.acquired) return false;
    } else {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('plan-task-admission-v1'))`);
    }
    const active = and(
      inArray(planTask.status, ACTIVE_STATUSES),
      or(gt(planTask.expiresAt, dbNow()), hasActiveLeaseCondition()),
    );
    const [globalCount] = await tx.select({ value: count() }).from(planTask).where(active);
    const [newAccountCount] = await tx.select({ value: count() }).from(planTask).where(and(
      active,
      eq(planTask.accountClass, "new"),
    ));

    if ((globalCount?.value ?? 0) >= MAX_CONCURRENT_AUTHENTICATED_PLAN_ADMISSIONS) return false;
    const promoted = await tx.execute<{ id: string }>(sql`
        UPDATE ${planTask}
        SET status = 'pending'
        WHERE id = (
          SELECT candidate.id FROM ${planTask} AS candidate
          WHERE candidate.status = 'buffered'
            AND candidate.expires_at > now()
            AND candidate.attempts < ${PLAN_TASK_MAX_ATTEMPTS}
            AND (
              candidate.account_class <> 'new'
              OR ${newAccountCount?.value ?? 0} < ${MAX_CONCURRENT_NEW_ACCOUNT_PLAN_ADMISSIONS}
            )
            AND (
              SELECT count(*) FROM ${planTask} AS active_for_ip
              WHERE active_for_ip.status IN ('pending', 'running')
                AND (
                  active_for_ip.expires_at > now()
                  OR (active_for_ip.status = 'running' AND active_for_ip.lease_expires_at > now())
                )
                AND active_for_ip.request_ip_hmac = candidate.request_ip_hmac
            ) < ${MAX_CONCURRENT_PLAN_ACCOUNTS_PER_IP}
          ORDER BY random()
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id
      `);
    const promotedId = promoted.rows[0]?.id;
    if (promotedId) await tx.execute(sql`select pg_notify(${PLAN_TASK_NOTIFY_CHANNEL}, ${promotedId})`);
    return Boolean(promotedId);
  });
}

async function promoteBufferedPlanTaskBestEffort(options: { nonBlocking?: boolean } = {}): Promise<boolean> {
  try {
    return await promoteBufferedPlanTask(options);
  } catch (error) {
    console.error(JSON.stringify({
      level: "error",
      event: "plan_task_buffer_promotion_failed",
      message: error instanceof Error ? error.message : String(error),
    }));
    return false;
  }
}

export async function claimNextPlanTask(
  workerId = DEFAULT_WORKER_ID,
  options: { leaseTtlMs?: number } = {},
): Promise<ClaimedPlanTask | null> {
  // Refill any open admission slot BEFORE acquiring a running lease using a non-blocking
  // admission lock attempt so available pending tasks are never stalled behind admission contention.
  await promoteBufferedPlanTaskBestEffort({ nonBlocking: true });
  const row = await claimPendingPlanTask(workerId, options.leaseTtlMs);
  if (!row) return null;
  try {
    const { keys } = workspaceMasterKeys();
    const plaintext = decryptPlanTaskPayload({
      userId: row.userId,
      taskId: row.id,
      envelope: encryptedEnvelope(row),
      keys,
    });
    return {
      ...mapPlanTaskRow(row),
      payload: parsePlanTaskPayload(plaintext),
      leaseOwner: row.leaseOwner ?? workerId,
    };
  } catch (error) {
    await completePlanTask(row.id, {
      status: "failed",
      error: "任务数据无法读取，请重新提交。",
      errorCode: "AIC-PLAN-3004",
      leaseOwner: row.leaseOwner ?? workerId,
      attempts: row.attempts,
    });
    console.error(JSON.stringify({
      level: "error",
      event: "plan_task_payload_decrypt_failed",
      taskId: row.id,
      message: error instanceof Error ? error.message : String(error),
    }));
    return null;
  }
}

async function lockAndVerifyRunningLeaseInTx(
  tx: DatabaseTransaction,
  id: string,
  lease: { leaseOwner: string; attempts: number },
): Promise<boolean> {
  const [locked] = await tx
    .select({
      status: planTask.status,
      leaseOwner: planTask.leaseOwner,
      attempts: planTask.attempts,
    })
    .from(planTask)
    .where(eq(planTask.id, id))
    .for("update")
    .limit(1);
  if (
    !locked
    || locked.status !== "running"
    || locked.leaseOwner !== lease.leaseOwner
    || locked.attempts !== lease.attempts
  ) {
    return false;
  }
  const [postLock] = await tx
    .select({
      leaseActive: sql<boolean>`(${planTask.leaseExpiresAt} is not null and ${planTask.leaseExpiresAt} > clock_timestamp())`,
    })
    .from(planTask)
    .where(eq(planTask.id, id))
    .limit(1);
  return postLock?.leaseActive === true;
}

export async function renewPlanTaskLease(input: {
  id: string;
  leaseOwner: string;
  attempts: number;
  leaseTtlMs?: number;
}): Promise<{ renewed: boolean; leaseExpiresAt: Date | null }> {
  const safeLeaseTtlMs = Math.max(1_000, Math.trunc(input.leaseTtlMs ?? PLAN_TASK_LEASE_TTL_MS));
  return getDatabase().transaction(async (tx) => {
    const valid = await lockAndVerifyRunningLeaseInTx(tx, input.id, {
      leaseOwner: input.leaseOwner,
      attempts: input.attempts,
    });
    if (!valid) return { renewed: false, leaseExpiresAt: null };
    const updated = await tx
      .update(planTask)
      .set({
        leaseExpiresAt: dbClockNowPlusMs(safeLeaseTtlMs),
        heartbeatAt: dbClockNow(),
      })
      .where(eq(planTask.id, input.id))
      .returning({ leaseExpiresAt: planTask.leaseExpiresAt });
    return {
      renewed: updated.length === 1,
      leaseExpiresAt: updated[0]?.leaseExpiresAt ?? null,
    };
  });
}

export async function markPlanTaskExecutionStarted(
  id: string,
  source: "cache" | "solver",
  lease: { leaseOwner: string; attempts: number },
): Promise<boolean> {
  if (!lease?.leaseOwner || !Number.isInteger(lease?.attempts)) {
    throw new Error("markPlanTaskExecutionStarted requires a valid lease fence.");
  }
  return getDatabase().transaction(async (tx) => {
    const valid = await lockAndVerifyRunningLeaseInTx(tx, id, lease);
    if (!valid) return false;
    const updated = await tx.update(planTask).set({
      executionSource: source,
      solverStartedAt: source === "solver" ? dbClockNow() : null,
      solverFinishedAt: null,
    }).where(eq(planTask.id, id)).returning({ id: planTask.id });
    return updated.length === 1;
  });
}

export async function markPlanTaskSolverFinished(
  id: string,
  timing: {
    startedAt?: string;
    finishedAt?: string;
  } | undefined,
  lease: { leaseOwner: string; attempts: number },
): Promise<boolean> {
  if (!lease?.leaseOwner || !Number.isInteger(lease?.attempts)) {
    throw new Error("markPlanTaskSolverFinished requires a valid lease fence.");
  }
  const startedAt = timing?.startedAt ? new Date(timing.startedAt) : null;
  const finishedAt = timing?.finishedAt ? new Date(timing.finishedAt) : null;
  return getDatabase().transaction(async (tx) => {
    const valid = await lockAndVerifyRunningLeaseInTx(tx, id, lease);
    if (!valid) return false;
    const updated = await tx.update(planTask).set({
      ...(startedAt && Number.isFinite(startedAt.getTime()) ? { solverStartedAt: startedAt } : {}),
      solverFinishedAt: finishedAt && Number.isFinite(finishedAt.getTime()) ? finishedAt : dbClockNow(),
    })
      .where(eq(planTask.id, id))
      .returning({ id: planTask.id });
    return updated.length === 1;
  });
}

type DatabaseTransaction = Parameters<Parameters<ReturnType<typeof getDatabase>["transaction"]>[0]>[0];

function hasSavedPlanBindingForTx(input: PlanRunSummaryInput): boolean {
  return input.status === "success"
    && Boolean(input.userId)
    && Boolean(input.calculationContext)
    && /^[a-f0-9]{64}$/.test(input.publicResultSha256 ?? "")
    && /^[a-f0-9]{64}$/.test(input.operboxContentHmac ?? "")
    && Boolean(input.operboxHmacKeyVersion);
}

function buildPlanRunValues(input: PlanRunSummaryInput, allowSavedPlanBinding: boolean) {
  const createdAt = input.createdAt ?? new Date();
  const expiresAt = new Date(createdAt.getTime() + BUSINESS_DATA_TTL_MS);
  const includeSavedPlanBinding = allowSavedPlanBinding && hasSavedPlanBindingForTx(input);
  const artifactStatus = input.artifactStatus ?? (input.artifact ? "complete" : "none");
  return {
    diagnosticId: input.diagnosticId,
    userId: input.userId ?? null,
    dataOwnerTag: input.dataOwnerTag ?? null,
    sourceType: input.sourceType,
    status: input.status,
    layoutTemplate: input.layoutTemplate.slice(0, 120),
    roomCount: input.roomCount,
    operatorCount: input.operatorCount,
    rotation: input.rotation.slice(0, 80),
    fiammettaEnable: input.fiammettaEnable,
    durationMs: input.durationMs == null ? null : Math.max(0, Math.round(input.durationMs)),
    executionSource: input.executionSource ?? null,
    solverDurationMs: input.solverDurationMs == null ? null : Math.max(0, Math.round(input.solverDurationMs)),
    workerDurationMs: input.workerDurationMs == null ? null : Math.max(0, Math.round(input.workerDurationMs)),
    errorCode: input.errorCode ?? null,
    solverExecutableSha256: input.solver?.solver_executable_sha256 ?? null,
    protocolVersion: input.solver?.protocol_version ?? null,
    planSchemaVersion: input.solver?.plan_schema_version ?? null,
    artifactKey: input.artifact?.key ?? null,
    artifactBytes: input.artifact?.bytes ?? null,
    artifactSha256: input.artifact?.sha256 ?? null,
    artifactStatus,
    artifactFinalizedAt: input.artifactFinalizedAt ?? (artifactStatus === "complete" ? createdAt : null),
    calculationContext: includeSavedPlanBinding ? input.calculationContext ?? null : null,
    publicResultSha256: includeSavedPlanBinding ? input.publicResultSha256 ?? null : null,
    operboxContentHmac: includeSavedPlanBinding ? input.operboxContentHmac ?? null : null,
    operboxHmacKeyVersion: includeSavedPlanBinding ? input.operboxHmacKeyVersion ?? null : null,
    createdAt,
    expiresAt,
  };
}

async function recordPlanRunInTx(tx: DatabaseTransaction, input: PlanRunSummaryInput): Promise<boolean> {
  if (!hasSavedPlanBindingForTx(input) || !input.userId) {
    await tx
      .insert(planRun)
      .values(buildPlanRunValues(input, true))
      .onConflictDoNothing({ target: planRun.diagnosticId });
    return true;
  }
  const userId = input.userId;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${userId}))`);
  const [consent] = await tx.select({ revokedAt: policyConsent.revokedAt })
    .from(policyConsent)
    .where(and(
      eq(policyConsent.userId, userId),
      eq(policyConsent.termsVersion, TERMS_VERSION),
      eq(policyConsent.privacyVersion, PRIVACY_VERSION),
    ))
    .limit(1);
  await tx
    .insert(planRun)
    .values(buildPlanRunValues(input, Boolean(consent && !consent.revokedAt)))
    .onConflictDoNothing({ target: planRun.diagnosticId });
  return true;
}

export type PlanTaskCacheCommitAction =
  | {
      kind: "hit";
      cacheKeyHmac: string;
      expectedCacheVersion?: string;
      diagnosticId: string;
      cacheReferenceUserId: string | null;
    }
  | {
      kind: "lease";
      lease: {
        kind: "lease";
        keyHmac: string;
        leaseOwner: string;
        rotation: string;
        expectedSolver?: PlanCacheSolverBinding;
      };
      diagnosticId: string;
      cacheReferenceUserId: string | null;
      result: PublicPlanData;
      fallbackUsed?: boolean;
    };

class PlanTaskCacheInvalidatedRollbackError extends Error {
  constructor() {
    super("Plan cache invalidated during task finalization.");
  }
}

export async function reconcilePlanTaskAttemptOutcome(input: {
  taskId: string;
  attempt: number;
  diagnosticId: string;
}): Promise<"committed_done" | "committed_failed" | "not_committed" | "unknown"> {
  try {
    return await getDatabase().transaction(async (tx) => {
      // Wait for any in-flight finalizePlanTaskAttempt transaction on this task row to commit or roll back.
      await tx
        .select({ status: planTask.status, attempts: planTask.attempts })
        .from(planTask)
        .where(eq(planTask.id, input.taskId))
        .for("update")
        .limit(1);
      if (!input.diagnosticId || !input.diagnosticId.trim()) {
        return "not_committed";
      }
      const [runRow] = await tx
        .select({ status: planRun.status })
        .from(planRun)
        .where(eq(planRun.diagnosticId, input.diagnosticId))
        .limit(1);
      if (runRow?.status === "success") return "committed_done";
      if (runRow?.status === "failed") return "committed_failed";
      // 仅当存在匹配 diagnosticId 的 plan_run 行时才授权 committed_done / committed_failed；
      // 绝不将租约恢复器写入的 task.status='failed' 误判为已提交诊断产物。
      return "not_committed";
    });
  } catch {
    return "unknown";
  }
}

export async function finalizePlanTaskAttempt(input: {
  taskId: string;
  leaseOwner: string;
  attempts: number;
  outcome:
    | { status: "done"; result: PublicPlanData }
    | { status: "failed"; error?: string | null; errorCode?: AppErrorCode | null; diagnosticId?: string | null };
  runRecord?: PlanRunSummaryInput | null;
  cacheAction?: PlanTaskCacheCommitAction | null;
}): Promise<{ committed: boolean; runStored: boolean; referenceStored: boolean; cacheInvalidated?: boolean }> {
  const sanitizedOutcomeResult = input.outcome.status === "done"
    ? sanitizePublicPlanOutput(input.outcome.result)
    : null;
  if (input.outcome.status === "done" && !sanitizedOutcomeResult) {
    throw new Error("Plan task result failed public whitelist sanitization.");
  }
  const failureMeta = input.outcome.status === "failed"
    ? encodePlanTaskFailureMeta({
        errorCode: input.outcome.errorCode,
        diagnosticId: input.outcome.diagnosticId,
      })
    : null;
  try {
    return await getDatabase().transaction(async (tx) => {
      const valid = await lockAndVerifyRunningLeaseInTx(tx, input.taskId, {
        leaseOwner: input.leaseOwner,
        attempts: input.attempts,
      });
      if (!valid) {
        return { committed: false, runStored: false, referenceStored: false };
      }

      if (input.cacheAction?.kind === "hit") {
        const hitUserId = input.cacheAction.cacheReferenceUserId;
        if (hitUserId) {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${hitUserId}))`);
        }
        const [lockedCache] = await tx
          .select({
            publicResult: planCache.publicResult,
            createdAt: planCache.createdAt,
            solverExecutableSha256: planCache.solverExecutableSha256,
            protocolVersion: planCache.protocolVersion,
            planSchemaVersion: planCache.planSchemaVersion,
            notExpired: sql<boolean>`(${planCache.expiresAt} > clock_timestamp())`,
          })
          .from(planCache)
          .where(eq(planCache.keyHmac, input.cacheAction.cacheKeyHmac))
          .for("update")
          .limit(1);
        if (
          !lockedCache
          || lockedCache.publicResult === null
          || !lockedCache.notExpired
          || lockedCache.protocolVersion !== HTTP_CACHE_PROTOCOL_VERSION
          || lockedCache.planSchemaVersion !== HTTP_CACHE_PLAN_SCHEMA_VERSION
          || (
            input.cacheAction.expectedCacheVersion !== undefined
            && computePlanCacheVersion(lockedCache) !== input.cacheAction.expectedCacheVersion
          )
        ) {
          throw new PlanTaskCacheInvalidatedRollbackError();
        }
      }

      const updated = await tx
        .update(planTask)
        .set({
          status: input.outcome.status,
          result: input.outcome.status === "done" ? sanitizedOutcomeResult : failureMeta,
          error: input.outcome.status === "failed" ? input.outcome.error?.slice(0, 500) ?? null : null,
          finishedAt: dbClockNow(),
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
          ...clearedPayloadColumns(),
        })
        .where(eq(planTask.id, input.taskId))
        .returning({ id: planTask.id });

      if (updated.length !== 1) {
        return { committed: false, runStored: false, referenceStored: false };
      }

      let runStored = false;
      if (input.runRecord) {
        runStored = await recordPlanRunInTx(tx, input.runRecord);
      }

      let referenceStored = false;
      if (input.cacheAction) {
        if (input.cacheAction.kind === "hit") {
          const refStatus = await recordPlanCacheReferenceWithStatusInTx(tx, {
            cacheKeyHmac: input.cacheAction.cacheKeyHmac,
            expectedCacheVersion: input.cacheAction.expectedCacheVersion,
            diagnosticId: input.cacheAction.diagnosticId,
            userId: input.cacheAction.cacheReferenceUserId,
            requirePublished: true,
          });
          if (refStatus === "stored") {
            referenceStored = runStored;
          } else if (refStatus === "consent_revoked") {
            if (runStored && input.cacheAction.cacheReferenceUserId) {
              await evictPlanCacheKeysInTx(tx, [input.cacheAction.cacheKeyHmac]);
            }
          } else {
            // 二次校验发现缓存已失效/过期/缺失：在事务内抛出触发整体回滚，不留孤立 plan_run / done 状态或通知。
            throw new PlanTaskCacheInvalidatedRollbackError();
          }
        } else {
          const { lease, diagnosticId, cacheReferenceUserId, result, fallbackUsed } = input.cacheAction;
          const solverMatches = doesSolverMatchCacheLease(lease, input.runRecord?.solver);
          if (!runStored || fallbackUsed || !solverMatches) {
            await releasePlanCacheLeaseInTx(tx, lease);
          } else {
            const publishOutcome = await publishPlanCacheAndRecordReferenceInTx(tx, {
              lease,
              diagnosticId,
              cacheReferenceUserId,
              result,
              actualSolver: input.runRecord?.solver,
            });
            referenceStored = publishOutcome.status === "stored";
          }
        }
      }

      await tx.execute(sql`select pg_notify(${PLAN_TASK_NOTIFY_CHANNEL}, ${input.taskId})`);
      return { committed: true, runStored, referenceStored };
    });
  } catch (error) {
    if (error instanceof PlanTaskCacheInvalidatedRollbackError) {
      return { committed: false, runStored: false, referenceStored: false, cacheInvalidated: true };
    }
    throw error;
  }
}

export async function completePlanTask(
  id: string,
  input:
    | { status: "done"; result: PublicPlanData; leaseOwner: string; attempts: number }
    | { status: "failed"; error?: string | null; errorCode?: AppErrorCode | null; diagnosticId?: string | null; leaseOwner: string; attempts: number },
): Promise<boolean> {
  if (!input.leaseOwner || !Number.isInteger(input.attempts)) {
    throw new Error("completePlanTask requires a valid lease fence.");
  }
  const sanitizedResult = input.status === "done" ? sanitizePublicPlanOutput(input.result) : null;
  if (input.status === "done" && !sanitizedResult) {
    throw new Error("Plan task result failed public whitelist sanitization.");
  }
  const failureMeta = input.status === "failed"
    ? encodePlanTaskFailureMeta({
        errorCode: input.errorCode,
        diagnosticId: input.diagnosticId,
      })
    : null;
  return getDatabase().transaction(async (tx) => {
    const valid = await lockAndVerifyRunningLeaseInTx(tx, id, {
      leaseOwner: input.leaseOwner,
      attempts: input.attempts,
    });
    if (!valid) return false;
    const updated = await tx
      .update(planTask)
      .set({
        status: input.status,
        result: input.status === "done" ? sanitizedResult : failureMeta,
        error: input.status === "failed" ? input.error?.slice(0, 500) ?? null : null,
        finishedAt: dbClockNow(),
        leaseOwner: null,
        leaseExpiresAt: null,
        heartbeatAt: null,
        ...clearedPayloadColumns(),
      })
      .where(eq(planTask.id, id))
      .returning({ id: planTask.id });
    if (updated.length !== 1) return false;
    await tx.execute(sql`select pg_notify(${PLAN_TASK_NOTIFY_CHANNEL}, ${id})`);
    return true;
  });
}

export async function cancelPlanTask(id: string): Promise<"cancelled" | "running" | "unavailable"> {
  return getDatabase().transaction(async (tx) => {
    const updated = await tx
      .update(planTask)
      .set({
        status: "cancelled",
        result: null,
        finishedAt: dbClockNow(),
        leaseOwner: null,
        leaseExpiresAt: null,
        heartbeatAt: null,
        ...clearedPayloadColumns(),
      })
      .where(and(eq(planTask.id, id), inArray(planTask.status, ["buffered", "pending"])))
      .returning({ id: planTask.id });
    if (updated.length > 0) {
      await tx.execute(sql`select pg_notify(${PLAN_TASK_NOTIFY_CHANNEL}, ${id})`);
      return "cancelled";
    }
    const [row] = await tx
      .select({ status: planTask.status })
      .from(planTask)
      .where(and(
        eq(planTask.id, id),
        or(gt(planTask.expiresAt, dbClockNow()), hasActiveLeaseCondition()),
      ))
      .limit(1);
    if (!row) return "unavailable";
    return row.status === "running" ? "running" : "unavailable";
  });
}

export async function planQueuePosition(id: string): Promise<number> {
  const [task] = await getDatabase()
    .select({ id: planTask.id, createdAt: planTask.createdAt })
    .from(planTask)
    .where(and(eq(planTask.id, id), gt(planTask.expiresAt, dbNow())))
    .limit(1);
  if (!task) return 1;
  const [row] = await getDatabase()
    .select({ value: count() })
    .from(planTask)
    .where(and(
      eq(planTask.status, "pending"),
      or(
        lt(planTask.createdAt, task.createdAt),
        and(eq(planTask.createdAt, task.createdAt), lt(planTask.id, task.id)),
      ),
      gt(planTask.expiresAt, dbNow()),
    ));
  return (row?.value ?? 0) + 1;
}

export async function planSelectionPoolSize(): Promise<number> {
  const [row] = await getDatabase()
    .select({ value: count() })
    .from(planTask)
    .where(and(eq(planTask.status, "buffered"), gt(planTask.expiresAt, dbNow())));
  return row?.value ?? 0;
}

export async function cleanupExpiredPlanTasks(ignoredNow?: Date): Promise<number> {
  if (ignoredNow !== undefined && !(ignoredNow instanceof Date)) {
    throw new TypeError("ignoredNow must be a Date when provided.");
  }
  return getDatabase().transaction(async (tx) => {
    // 严禁在 lease_expires_at > now() 期间因任务 TTL 到期而修改或删除 status = 'running' 行。
    // 注：过期行按既有清理周期会在本事务随后的 DELETE 中立即清除；此处仍原子写入受控失败元数据，
    // 但不声称任务 API 在清理后可继续观测已过期行（历史审计保留在服务端私有日志中）。
    await tx.update(planTask).set({
      status: "failed",
      result: encodePlanTaskFailureMeta({ errorCode: "AIC-PLAN-3003" }),
      error: "任务已过期，请重新提交。",
      finishedAt: dbNow(),
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      ...clearedPayloadColumns(),
    }).where(and(
      expiredAtOrBeforeNow(),
      eq(planTask.status, "running"),
      staleOrUnleasedCondition(),
    ));
    const deleted = await tx.delete(planTask)
      .where(and(
        expiredAtOrBeforeNow(),
        or(
          sql`${planTask.status} <> 'running'`,
          staleOrUnleasedCondition(),
        ),
      ))
      .returning({ id: planTask.id });
    await tx.delete(planWorkerHeartbeat)
      .where(lte(planWorkerHeartbeat.heartbeatAt, dbNowMinusMs(WORKER_HEARTBEAT_RETENTION_MS)));
    return deleted.length;
  });
}

export async function recoverStaleRunningTasks(ignoredNow?: Date): Promise<{ recovered: number; failed: number }> {
  if (ignoredNow !== undefined && !(ignoredNow instanceof Date)) {
    throw new TypeError("ignoredNow must be a Date when provided.");
  }
  return getDatabase().transaction(async (tx) => {
    // 仅回收无租约（兼容迁移期 NULL）或租约已过期的 running 行，绝不抢占存活 Worker 的任务。
    const failed = await tx.update(planTask).set({
      status: "failed",
      result: encodePlanTaskFailureMeta({ errorCode: "AIC-PLAN-3001" }),
      error: "任务执行中断，请重新提交。",
      finishedAt: dbClockNow(),
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      ...clearedPayloadColumns(),
    }).where(and(
      eq(planTask.status, "running"),
      staleOrUnleasedCondition(),
      or(expiredAtOrBeforeNow(), gte(planTask.attempts, PLAN_TASK_MAX_ATTEMPTS)),
    )).returning({ id: planTask.id });
    const recovered = await tx.update(planTask).set({
      status: "pending",
      result: null,
      startedAt: null,
      solverStartedAt: null,
      solverFinishedAt: null,
      executionSource: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
    }).where(and(
      eq(planTask.status, "running"),
      staleOrUnleasedCondition(),
      gt(planTask.expiresAt, dbClockNow()),
      lt(planTask.attempts, PLAN_TASK_MAX_ATTEMPTS),
    )).returning({ id: planTask.id });
    if (recovered.length > 0) await tx.execute(sql`select pg_notify(${PLAN_TASK_NOTIFY_CHANNEL}, 'recovery')`);
    return { recovered: recovered.length, failed: failed.length };
  });
}

export async function recordPlanWorkerHeartbeat(input: {
  workerId?: string;
  releaseSha: string;
  startedAt: Date;
  heartbeatAt?: Date;
  solverLanes?: number;
  pipelineDepth?: number;
  inFlight?: number;
  serviceTimeEwmaMs?: number | null;
}): Promise<void> {
  const workerId = input.workerId?.trim() || DEFAULT_WORKER_ID;
  const heartbeatAtValue = input.heartbeatAt ?? dbNow();
  await getDatabase().insert(planWorkerHeartbeat).values({
    id: workerId,
    releaseSha: input.releaseSha,
    startedAt: input.startedAt,
    heartbeatAt: heartbeatAtValue,
    solverLanes: input.solverLanes ?? PLAN_TASK_WORKER_CONCURRENCY,
    pipelineDepth: input.pipelineDepth ?? 2,
    inFlight: input.inFlight ?? 0,
    serviceTimeEwmaMs: input.serviceTimeEwmaMs ?? null,
  }).onConflictDoUpdate({
    target: planWorkerHeartbeat.id,
    set: {
      releaseSha: input.releaseSha,
      startedAt: input.startedAt,
      heartbeatAt: heartbeatAtValue,
      solverLanes: input.solverLanes ?? PLAN_TASK_WORKER_CONCURRENCY,
      pipelineDepth: input.pipelineDepth ?? 2,
      inFlight: input.inFlight ?? 0,
      serviceTimeEwmaMs: input.serviceTimeEwmaMs ?? null,
    },
  });
}

type PlanTaskListenerDependencies = {
  connect: () => Promise<PoolClient>;
  reconnectDelayMs: number;
};

export async function listenForPlanTaskAvailability(
  onNotify: () => void,
  dependencies: PlanTaskListenerDependencies = {
    connect: () => getDatabasePool().connect(),
    reconnectDelayMs: 2_000,
  },
): Promise<() => Promise<void>> {
  type ActiveListener = {
    client: PoolClient;
    notification: (message: Notification) => void;
    error: (error: Error) => void;
    end: () => void;
    released: boolean;
  };

  let stopped = false;
  let active: ActiveListener | null = null;
  let connecting: Promise<void> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, Math.max(0, dependencies.reconnectDelayMs));
    reconnectTimer.unref();
  };

  const release = (listener: ActiveListener, error?: Error) => {
    if (listener.released) return;
    listener.released = true;
    listener.client.off("notification", listener.notification);
    listener.client.off("error", listener.error);
    listener.client.off("end", listener.end);
    if (active === listener) active = null;
    try {
      listener.client.release(error);
    } catch {
      // The pool may already have discarded a broken client.
    }
  };

  const connectionFailed = (listener: ActiveListener, error: Error) => {
    if (listener.released) return;
    console.error("[plan-worker] LISTEN connection lost; retrying:", error);
    release(listener, error);
    scheduleReconnect();
  };

  const connect = async () => {
    if (stopped || connecting || active) return;
    const task = (async () => {
      let listener: ActiveListener | null = null;
      try {
        const client = await dependencies.connect();
        listener = {
          client,
          notification: (message) => {
            if (message.channel === PLAN_TASK_NOTIFY_CHANNEL) onNotify();
          },
          error: (error) => {
            if (listener) connectionFailed(listener, error);
          },
          end: () => {
            if (listener) connectionFailed(listener, new Error("PostgreSQL LISTEN connection ended."));
          },
          released: false,
        };
        active = listener;
        client.on("notification", listener.notification);
        client.on("error", listener.error);
        client.on("end", listener.end);
        await client.query(`LISTEN ${PLAN_TASK_NOTIFY_CHANNEL}`);
        if (stopped) release(listener);
      } catch (error) {
        if (listener) release(listener, error instanceof Error ? error : new Error(String(error)));
        console.error("[plan-worker] LISTEN unavailable; retrying while safety polling remains active:", error);
        scheduleReconnect();
      }
    })();
    connecting = task;
    try {
      await task;
    } finally {
      if (connecting === task) connecting = null;
      if (!stopped && !active && !reconnectTimer) scheduleReconnect();
    }
  };

  await connect();
  return async () => {
    stopped = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    await connecting?.catch(() => undefined);
    const listener = active;
    if (!listener) return;
    listener.client.off("error", listener.error);
    listener.client.off("end", listener.end);
    await listener.client.query(`UNLISTEN ${PLAN_TASK_NOTIFY_CHANNEL}`).catch(() => undefined);
    release(listener);
  };
}

export async function getPlanWorkerHealth(input: {
  expectedReleaseSha: string;
  now?: Date;
}): Promise<{ ready: boolean; releaseSha: string | null; heartbeatAt: Date | null }> {
  const validExpected = /^[0-9a-f]{40}$/.test(input.expectedReleaseSha);
  const freshnessCondition = input.now
    ? gte(planWorkerHeartbeat.heartbeatAt, new Date(input.now.getTime() - PLAN_WORKER_HEARTBEAT_MAX_AGE_MS))
    : gte(planWorkerHeartbeat.heartbeatAt, dbNowMinusMs(PLAN_WORKER_HEARTBEAT_MAX_AGE_MS));
  const rows = await getDatabase()
    .select()
    .from(planWorkerHeartbeat)
    .where(freshnessCondition)
    .orderBy(desc(planWorkerHeartbeat.heartbeatAt));
  const matched = validExpected
    ? rows.find((row) => row.releaseSha === input.expectedReleaseSha)
    : undefined;
  const latest = matched ?? rows[0];
  return {
    ready: Boolean(matched),
    releaseSha: latest?.releaseSha ?? null,
    heartbeatAt: latest?.heartbeatAt ?? null,
  };
}
