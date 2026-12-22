import { randomUUID } from "node:crypto";

import { normalizePersistedPlanData } from "@riic/arknights-domain/persistence";
import { decodeSubmittableRotationKey } from "@riic/arknights-domain/rotation-settings";
import { isAppErrorCode, PublicApiError } from "@riic/platform-server/api-contract";
import { diagnosticText } from "@riic/platform-server/diagnostic-text";
import { makeDiagnostic, persistDiagnostic } from "@riic/platform-server/request-diagnostics";
import { getDatabasePool } from "@riic/platform-server/db";
import {
  assertPlanArtifactStorageReady,
  cancelSolverBackendJob,
  describePlanArtifact,
  discardStagedPlanArtifact,
  enqueuePlanArtifactFinalization,
  getHealth,
  getPlanCacheSolverIdentity,
  promoteStagedPlanArtifact,
  resumePendingPlanArtifactFinalizations,
  runPlan,
  savePlanFailureArtifact,
  waitForPlanArtifactFinalizers,
} from "@riic/platform-server/infra";
import {
  doesSolverMatchCacheLease,
  releasePlanCacheLease,
  resolvePlanCache,
  type PlanCacheResolution,
} from "@riic/platform-server/plan-cache";
import { publicPlanSha256, resolveSavedPlanCalculationContext } from "@riic/platform-server/plan-result-binding";
import {
  claimNextPlanTask,
  cleanupExpiredPlanTasks,
  createWorkerInstanceId,
  finalizePlanTaskAttempt,
  listenForPlanTaskAvailability,
  markPlanTaskExecutionStarted,
  markPlanTaskSolverFinished,
  reconcilePlanTaskAttemptOutcome,
  recordPlanWorkerHeartbeat,
  recoverStaleRunningTasks,
  renewPlanTaskLease,
  PLAN_TASK_LEASE_RENEW_INTERVAL_MS,
  PLAN_TASK_LEASE_TTL_MS,
  PLAN_TASK_WORKER_CONCURRENCY,
  type ClaimedPlanTask,
} from "../apps/arknights/src/server/plan-task.ts";
import { sanitizePublicPlanOutput, toPublicPlanData } from "@riic/platform-server/public-plan";

const HEARTBEAT_INTERVAL_MS = 5_000;
const CLEANUP_INTERVAL_MS = 60_000;
const LEASE_RECOVERY_INTERVAL_MS = 15_000;
// Keep one task computing while the sibling task for the same persistent solver lane
// performs cache/database/artifact work. The serve client still serializes plan.compute.
const PLAN_TASK_PIPELINE_DEPTH = 2;

function errorCodeOf(error: unknown) {
  return error instanceof PublicApiError ? error.code : "AIC-SYS-5000";
}

async function cancelBackendJobBestEffort(
  jobId: string,
  expectedIdentity?: { clientJobKey: string; taskId?: string; attempt?: number },
): Promise<void> {
  await cancelSolverBackendJob(jobId, expectedIdentity);
}

type PlanTaskExecutionDependencies = {
  getCacheSolverIdentity: typeof getPlanCacheSolverIdentity;
  resolveCache: typeof resolvePlanCache;
  markExecutionStarted: typeof markPlanTaskExecutionStarted;
  normalizePersisted: typeof normalizePersistedPlanData;
  resolveCalculationContext: typeof resolveSavedPlanCalculationContext;
  publicResultSha256: typeof publicPlanSha256;
  finalizeAttempt: typeof finalizePlanTaskAttempt;
  reconcileAttemptOutcome?: typeof reconcilePlanTaskAttemptOutcome;
  renewLease: typeof renewPlanTaskLease;
  cancelBackendJob: (
    jobId: string,
    expectedIdentity?: { clientJobKey: string; taskId?: string; attempt?: number },
  ) => Promise<void>;
  runPlan: typeof runPlan;
  markSolverFinished: typeof markPlanTaskSolverFinished;
  toPublicPlanData: typeof toPublicPlanData;
  sanitizePublicPlanOutput?: typeof sanitizePublicPlanOutput;
  describeArtifact: typeof describePlanArtifact;
  promoteStagedArtifact: typeof promoteStagedPlanArtifact;
  discardStagedArtifact: typeof discardStagedPlanArtifact;
  saveFailureArtifact: typeof savePlanFailureArtifact;
  releaseCacheLease: typeof releasePlanCacheLease;
  enqueueArtifact: typeof enqueuePlanArtifactFinalization;
  leaseRenewIntervalMs: number;
  leaseTtlMs?: number;
  leaseRenewSafetyMarginMs?: number;
};

const productionTaskExecutionDependencies: PlanTaskExecutionDependencies = {
  getCacheSolverIdentity: getPlanCacheSolverIdentity,
  resolveCache: resolvePlanCache,
  markExecutionStarted: markPlanTaskExecutionStarted,
  normalizePersisted: normalizePersistedPlanData,
  resolveCalculationContext: resolveSavedPlanCalculationContext,
  publicResultSha256: publicPlanSha256,
  finalizeAttempt: finalizePlanTaskAttempt,
  reconcileAttemptOutcome: reconcilePlanTaskAttemptOutcome,
  renewLease: renewPlanTaskLease,
  cancelBackendJob: cancelBackendJobBestEffort,
  runPlan,
  markSolverFinished: markPlanTaskSolverFinished,
  toPublicPlanData,
  sanitizePublicPlanOutput,
  describeArtifact: describePlanArtifact,
  promoteStagedArtifact: promoteStagedPlanArtifact,
  discardStagedArtifact: discardStagedPlanArtifact,
  saveFailureArtifact: savePlanFailureArtifact,
  releaseCacheLease: releasePlanCacheLease,
  enqueueArtifact: enqueuePlanArtifactFinalization,
  leaseRenewIntervalMs: PLAN_TASK_LEASE_RENEW_INTERVAL_MS,
  leaseTtlMs: PLAN_TASK_LEASE_TTL_MS,
};

export async function waitForPlanExecutionUpdates(timeoutMs: number): Promise<boolean> {
  // Timing metrics and plan_run writes now commit inside the same DB transaction as task finalization.
  return Number.isFinite(timeoutMs) && timeoutMs >= 0;
}

export async function executePlanTask(
  task: ClaimedPlanTask,
  serveLane: number,
  dependencies: PlanTaskExecutionDependencies = productionTaskExecutionDependencies,
): Promise<number | null> {
  const { id, attempts, payload } = task;
  const leaseOwner = task.leaseOwner || "unknown-worker";
  const workerStartedAt = performance.now();
  const attemptDiagnosticId = randomUUID();
  const clientJobKey = `task:${id}:attempt:${attempts}`;
  let diagnosticId: string = attemptDiagnosticId;
  let taskSource: "cache" | "solver" | "failed" = "failed";
  let solverDurationMs: number | null = null;
  let artifactResult: Awaited<ReturnType<typeof runPlan>> | null = null;
  let lease: Extract<PlanCacheResolution, { kind: "lease" }> | null = null;
  let leaseLost = false;
  let committedOrAbandoned = false;
  let activeJobId: string | null = null;
  let jobIdentityMismatch = false;
  let renewTimer: ReturnType<typeof setInterval> | null = null;
  let renewalInFlight = false;
  const abortController = new AbortController();

  const leaseTtlMs = Math.max(200, dependencies.leaseTtlMs ?? PLAN_TASK_LEASE_TTL_MS);
  const defaultSafetyMargin = Math.min(Math.max(2_000, dependencies.leaseRenewIntervalMs), Math.floor(leaseTtlMs / 2));
  const safetyMarginMs = Math.max(50, dependencies.leaseRenewSafetyMarginMs ?? defaultSafetyMargin);
  const maxUnconfirmedLeaseMs = Math.max(50, leaseTtlMs - safetyMarginMs);
  let lastLeaseConfirmedAt = performance.now();

  const stopRenewLoop = () => {
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
  };

  const triggerLeaseLoss = () => {
    if (leaseLost || committedOrAbandoned) return;
    leaseLost = true;
    stopRenewLoop();
    abortController.abort(new Error("Task lease expired or reassigned."));
    if (activeJobId && !jobIdentityMismatch) {
      void dependencies.cancelBackendJob(activeJobId, {
        clientJobKey,
        taskId: id,
        attempt: attempts,
      }).catch(() => undefined);
    }
  };

  renewTimer = setInterval(() => {
    if (leaseLost || committedOrAbandoned) return;
    if (performance.now() - lastLeaseConfirmedAt >= maxUnconfirmedLeaseMs) {
      triggerLeaseLoss();
      return;
    }
    if (renewalInFlight) return;
    renewalInFlight = true;
    const attemptStartedAt = performance.now();
    void dependencies.renewLease({ id, leaseOwner, attempts })
      .then((res) => {
        if (res.renewed) {
          lastLeaseConfirmedAt = attemptStartedAt;
          return;
        }
        if (!committedOrAbandoned) triggerLeaseLoss();
      })
      .catch((renewError) => {
        const unconfirmedMs = Math.round(performance.now() - lastLeaseConfirmedAt);
        console.error(JSON.stringify({
          level: "error",
          event: "plan_task_lease_renew_failed",
          taskId: id,
          attempt: attempts,
          unconfirmedMs,
          message: diagnosticText(renewError instanceof Error ? renewError.message : String(renewError)),
        }));
        if (unconfirmedMs >= maxUnconfirmedLeaseMs && !committedOrAbandoned) {
          triggerLeaseLoss();
        }
      })
      .finally(() => { renewalInFlight = false; });
  }, dependencies.leaseRenewIntervalMs);
  renewTimer.unref?.();

  try {
    const decodedRotation = decodeSubmittableRotationKey(payload.rotation);
    if (!decodedRotation) {
      throw new PublicApiError("AIC-PLAN-3001", { message: `不支持的换班方式：${payload.rotation}` });
    }

    const cacheSolver = await dependencies.getCacheSolverIdentity();
    if (leaseLost || abortController.signal.aborted) {
      committedOrAbandoned = true;
      stopRenewLoop();
      return null;
    }
    if (cacheSolver) {
      for (let cacheAttempt = 0; cacheAttempt < 2; cacheAttempt += 1) {
        const cache = await dependencies.resolveCache({
          layout: payload.layout,
          operbox: payload.operbox,
          sourceType: payload.sourceType,
          sourceName: payload.sourceName ?? "",
          rotation: payload.rotation,
          fiammettaEnable: payload.fiammettaEnable,
          supportCombinationsEnable: payload.supportCombinationsEnable === true,
          solver: cacheSolver,
          signal: abortController.signal,
        });
        if (leaseLost || abortController.signal.aborted) {
          if (cache.kind === "lease") {
            await dependencies.releaseCacheLease(cache).catch(() => undefined);
          }
          committedOrAbandoned = true;
          stopRenewLoop();
          return null;
        }
        if (cache.kind === "hit") {
          taskSource = "cache";
          const sanitizeHit = dependencies.sanitizePublicPlanOutput ?? sanitizePublicPlanOutput;
          const sanitizedCacheResult = sanitizeHit(cache.result, { rotationKey: payload.rotation });
          if (!sanitizedCacheResult) throw new PublicApiError("AIC-SYS-5000");
          diagnosticId = sanitizedCacheResult.diagnosticId;
          const started = await dependencies.markExecutionStarted(id, "cache", { leaseOwner, attempts });
          if (!started || leaseLost || abortController.signal.aborted) {
            leaseLost = true;
            committedOrAbandoned = true;
            stopRenewLoop();
            return null;
          }
          const persistedResult = dependencies.normalizePersisted(sanitizedCacheResult, payload.rotation);
          if (!persistedResult) throw new PublicApiError("AIC-SYS-5000");
          const savedPlanContext = payload.operboxContentHmac && payload.operboxHmacKeyVersion
            ? dependencies.resolveCalculationContext(payload.calculationContext, persistedResult)
            : null;
          const commit = await dependencies.finalizeAttempt({
            taskId: id,
            leaseOwner,
            attempts,
            outcome: { status: "done", result: sanitizedCacheResult },
            runRecord: {
              diagnosticId: sanitizedCacheResult.diagnosticId,
              userId: task.userId,
              dataOwnerTag: payload.dataOwnerTag,
              sourceType: payload.sourceType,
              status: "success",
              layoutTemplate: payload.layoutTemplate,
              roomCount: payload.roomCount,
              operatorCount: payload.operatorCount,
              rotation: payload.rotation,
              fiammettaEnable: payload.fiammettaEnable,
              durationMs: sanitizedCacheResult.durationMs,
              workerDurationMs: Math.round(performance.now() - workerStartedAt),
              executionSource: "cache",
              solver: cacheSolver,
              artifact: null,
              calculationContext: savedPlanContext,
              publicResultSha256: savedPlanContext ? dependencies.publicResultSha256(persistedResult) : null,
              operboxContentHmac: savedPlanContext ? payload.operboxContentHmac : null,
              operboxHmacKeyVersion: savedPlanContext ? payload.operboxHmacKeyVersion : null,
            },
            cacheAction: {
              kind: "hit",
              cacheKeyHmac: cache.keyHmac,
              expectedCacheVersion: cache.cacheVersion,
              diagnosticId: sanitizedCacheResult.diagnosticId,
              cacheReferenceUserId: payload.cacheReferenceUserId,
            },
          });
          if (commit.cacheInvalidated && !leaseLost && !abortController.signal.aborted) {
            // Parent cache row was evicted/replaced before publish: re-lookup or fall through to solver.
            taskSource = "failed";
            diagnosticId = attemptDiagnosticId;
            continue;
          }
          committedOrAbandoned = true;
          stopRenewLoop();
          if (!commit.committed) {
            leaseLost = true;
          }
          return null;
        }
        if (cache.kind === "lease") lease = cache;
        break;
      }
    }

    taskSource = "solver";
    const started = await dependencies.markExecutionStarted(id, "solver", { leaseOwner, attempts });
    if (!started || leaseLost || abortController.signal.aborted) {
      leaseLost = true;
      committedOrAbandoned = true;
      stopRenewLoop();
      if (lease) {
        await dependencies.releaseCacheLease(lease).catch(() => undefined);
        lease = null;
      }
      return null;
    }

    artifactResult = await dependencies.runPlan({
      // runPlan normalizes its input in place. Keep the encrypted task payload intact
      // so a later failure snapshot still contains the user's complete reproduction.
      layout: structuredClone(payload.layout),
      operbox: structuredClone(payload.operbox),
      sourceName: payload.sourceName,
      rotation: decodedRotation,
      fiammettaEnable: payload.fiammettaEnable,
      supportCombinationsEnable: payload.supportCombinationsEnable === true,
      dataOwnerTag: payload.dataOwnerTag,
    }, Object.assign({ serveLane, deferArtifacts: true }, {
      stageForCommit: true,
      taskId: id,
      attempt: attempts,
      runId: attemptDiagnosticId,
      verifiedSolver: cacheSolver,
      clientJobKey,
      signal: abortController.signal,
      onJobSubmitted: (jobId: string) => {
        activeJobId = jobId;
        if (leaseLost && !jobIdentityMismatch) {
          void dependencies.cancelBackendJob(jobId, {
            clientJobKey,
            taskId: id,
            attempt: attempts,
          }).catch(() => undefined);
        }
      },
      onIdentityMismatch: (jobId: string) => {
        if (activeJobId === jobId) {
          jobIdentityMismatch = true;
          activeJobId = null;
        }
      },
    }));
    activeJobId = null;

    if (leaseLost || abortController.signal.aborted) {
      committedOrAbandoned = true;
      stopRenewLoop();
      await dependencies.discardStagedArtifact({
        diagnosticId: artifactResult.runId ?? attemptDiagnosticId,
        runPath: artifactResult.runPath,
      }).catch(() => undefined);
      if (lease) {
        await dependencies.releaseCacheLease(lease).catch(() => undefined);
        lease = null;
      }
      return null;
    }

    await dependencies.markSolverFinished(id, {
      startedAt: artifactResult.solverStartedAt,
      finishedAt: artifactResult.solverFinishedAt,
    }, { leaseOwner, attempts }).catch(() => undefined);

    const result = artifactResult;
    diagnosticId = result.runId ?? attemptDiagnosticId;
    solverDurationMs = result.solverDurationMs ?? null;
    if (!result.success) {
      throw new PublicApiError("AIC-PLAN-3004", {
        cause: result.error ? new Error(result.error) : undefined,
      });
    }
    const rawPublicResult = dependencies.toPublicPlanData(
      result,
      {
        layoutLabel: payload.layoutTemplate,
        sourceName: payload.sourceName ?? "已导入的干员数据",
        layout: payload.layout,
        rotationKey: payload.rotation,
      },
      id,
    );
    const sanitizeOutcome = dependencies.sanitizePublicPlanOutput;
    const publicResult = sanitizeOutcome
      ? sanitizeOutcome(rawPublicResult, { rotationKey: payload.rotation })
      : rawPublicResult;
    if (!publicResult) {
      throw new PublicApiError("AIC-PLAN-3004", {
        cause: new Error("Solver output failed public whitelist sanitization."),
      });
    }
    const persistedResult = dependencies.normalizePersisted(publicResult, payload.rotation);
    const savedPlanContext = persistedResult && payload.operboxContentHmac && payload.operboxHmacKeyVersion
      ? dependencies.resolveCalculationContext(payload.calculationContext, persistedResult)
      : null;
    const artifact = await dependencies.describeArtifact(result);
    const workerDurationMs = Math.round(performance.now() - workerStartedAt);
    if (lease && !doesSolverMatchCacheLease(lease, result.solver)) {
      await dependencies.releaseCacheLease(lease).catch(() => undefined);
      lease = null;
    }
    let commit: Awaited<ReturnType<typeof dependencies.finalizeAttempt>>;
    try {
      commit = await dependencies.finalizeAttempt({
        taskId: id,
        leaseOwner,
        attempts,
        outcome: { status: "done", result: publicResult },
        runRecord: {
          diagnosticId,
          userId: task.userId,
          dataOwnerTag: payload.dataOwnerTag,
          sourceType: payload.sourceType,
          status: result.success ? "success" : "failed",
          layoutTemplate: payload.layoutTemplate,
          roomCount: payload.roomCount,
          operatorCount: payload.operatorCount,
          rotation: payload.rotation,
          fiammettaEnable: payload.fiammettaEnable,
          durationMs: result.durationMs,
          executionSource: "solver",
          solverDurationMs,
          workerDurationMs,
          errorCode: result.success ? null : "AIC-PLAN-3004",
          solver: result.solver,
          artifact,
          artifactStatus: result.artifactEnvelopePath ? "pending" : artifact ? "complete" : "none",
          calculationContext: savedPlanContext,
          publicResultSha256: savedPlanContext && persistedResult ? dependencies.publicResultSha256(persistedResult) : null,
          operboxContentHmac: savedPlanContext ? payload.operboxContentHmac : null,
          operboxHmacKeyVersion: savedPlanContext ? payload.operboxHmacKeyVersion : null,
          createdAt: result.startedAt ? new Date(result.startedAt) : new Date(),
        },
        cacheAction: lease
          ? {
              kind: "lease",
              lease,
              diagnosticId: publicResult.diagnosticId,
              cacheReferenceUserId: payload.cacheReferenceUserId,
              result: publicResult,
              fallbackUsed: result.fallbackUsed,
            }
          : null,
      });
    } catch (finalizeError) {
      const reconciled = dependencies.reconcileAttemptOutcome
        ? await dependencies.reconcileAttemptOutcome({ taskId: id, attempt: attempts, diagnosticId }).catch(() => "unknown" as const)
        : "unknown";
      if (reconciled === "committed_done") {
        committedOrAbandoned = true;
        stopRenewLoop();
        lease = null;
        await dependencies.promoteStagedArtifact(result).catch((promoteError) => {
          console.error(JSON.stringify({
            level: "error",
            event: "plan_artifact_promote_failed",
            taskId: id,
            diagnosticId,
            message: diagnosticText(promoteError instanceof Error ? promoteError.message : String(promoteError)),
          }));
        });
        dependencies.enqueueArtifact(result);
        return solverDurationMs === null ? null : Math.max(1, solverDurationMs);
      }
      if (reconciled === "committed_failed") {
        committedOrAbandoned = true;
        stopRenewLoop();
        if (lease) {
          await dependencies.releaseCacheLease(lease).catch(() => undefined);
          lease = null;
        }
        await dependencies.promoteStagedArtifact(result).catch((promoteError) => {
          console.error(JSON.stringify({
            level: "error",
            event: "plan_artifact_promote_failed",
            taskId: id,
            diagnosticId,
            message: diagnosticText(promoteError instanceof Error ? promoteError.message : String(promoteError)),
          }));
        });
        dependencies.enqueueArtifact(result);
        return null;
      }
      if (reconciled === "unknown") {
        committedOrAbandoned = true;
        stopRenewLoop();
        if (lease) {
          await dependencies.releaseCacheLease(lease).catch(() => undefined);
          lease = null;
        }
        console.error(JSON.stringify({
          level: "error",
          event: "plan_task_finalize_outcome_unknown",
          taskId: id,
          attempt: attempts,
          diagnosticId,
          message: diagnosticText(finalizeError instanceof Error ? finalizeError.message : String(finalizeError)),
        }));
        return null;
      }
      throw finalizeError;
    }
    committedOrAbandoned = true;
    stopRenewLoop();
    const settledLease = lease;
    lease = null;

    if (!commit.committed) {
      leaseLost = true;
      await dependencies.discardStagedArtifact({ diagnosticId, runPath: result.runPath }).catch(() => undefined);
      if (settledLease) await dependencies.releaseCacheLease(settledLease).catch(() => undefined);
      return null;
    }

    await dependencies.promoteStagedArtifact(result).catch((promoteError) => {
      console.error(JSON.stringify({
        level: "error",
        event: "plan_artifact_promote_failed",
        taskId: id,
        diagnosticId,
        message: diagnosticText(promoteError instanceof Error ? promoteError.message : String(promoteError)),
      }));
    });
    dependencies.enqueueArtifact(result);
    return solverDurationMs === null ? null : Math.max(1, solverDurationMs);
  } catch (error) {
    activeJobId = null;
    if (lease) {
      await dependencies.releaseCacheLease(lease).catch(() => undefined);
    }
    if (leaseLost || abortController.signal.aborted) {
      committedOrAbandoned = true;
      stopRenewLoop();
      await dependencies.discardStagedArtifact({
        diagnosticId: artifactResult?.runId ?? attemptDiagnosticId,
        runPath: artifactResult?.runPath,
      }).catch(() => undefined);
      return null;
    }

    const rawErrorCode = errorCodeOf(error);
    const errorCode = isAppErrorCode(rawErrorCode) ? rawErrorCode : "AIC-SYS-5000";
    const diagnosticReason = diagnosticText(artifactResult?.error)
      ?? diagnosticText(error instanceof Error ? error.message : String(error));
    const diagnosticCause = diagnosticText(error instanceof Error && error.cause instanceof Error ? error.cause.message : null);
    diagnosticId = artifactResult?.runId ?? attemptDiagnosticId;
    const deferredArtifact = artifactResult ? await dependencies.describeArtifact(artifactResult) : null;
    const fallbackArtifact = await dependencies.saveFailureArtifact({
      diagnosticId,
      layout: payload.layout,
      operbox: payload.operbox,
      sourceName: payload.sourceName,
      rotation: payload.rotation,
      fiammettaEnable: payload.fiammettaEnable,
      supportCombinationsEnable: payload.supportCombinationsEnable === true,
      dataOwnerTag: payload.dataOwnerTag,
      errorCode,
      diagnosticReason,
    }).catch((artifactError) => {
      console.error(JSON.stringify({
        level: "error",
        event: "plan_failure_artifact_write_failed",
        taskId: id,
        diagnosticId,
        message: diagnosticText(artifactError instanceof Error ? artifactError.message : String(artifactError)),
        errorType: artifactError instanceof Error ? artifactError.name : typeof artifactError,
      }));
      return null;
    });
    const artifact = fallbackArtifact ?? deferredArtifact;
    const workerDurationMs = Math.round(performance.now() - workerStartedAt);
    let commit: Awaited<ReturnType<typeof dependencies.finalizeAttempt>>;
    try {
      commit = await dependencies.finalizeAttempt({
        taskId: id,
        leaseOwner,
        attempts,
        outcome: {
          status: "failed",
          error: error instanceof PublicApiError ? error.message : "排班失败，请重试。",
          errorCode,
          diagnosticId,
        },
        runRecord: {
          diagnosticId,
          userId: task.userId,
          dataOwnerTag: payload.dataOwnerTag,
          sourceType: payload.sourceType,
          status: "failed",
          layoutTemplate: payload.layoutTemplate,
          roomCount: payload.roomCount,
          operatorCount: payload.operatorCount,
          rotation: payload.rotation,
          fiammettaEnable: payload.fiammettaEnable,
          errorCode,
          executionSource: taskSource === "failed" ? null : taskSource,
          durationMs: artifactResult?.durationMs ?? workerDurationMs,
          solver: artifactResult?.solver,
          solverDurationMs,
          workerDurationMs,
          artifact,
          artifactStatus: deferredArtifact && artifactResult?.artifactEnvelopePath
            ? "pending"
            : artifact ? "complete" : "none",
          createdAt: new Date(),
        },
        cacheAction: null,
      });
    } catch (failureFinalizeError) {
      const reconciled = dependencies.reconcileAttemptOutcome
        ? await dependencies.reconcileAttemptOutcome({ taskId: id, attempt: attempts, diagnosticId }).catch(() => "unknown" as const)
        : "unknown";
      committedOrAbandoned = true;
      stopRenewLoop();
      if (reconciled === "not_committed") {
        await dependencies.discardStagedArtifact({ diagnosticId, runPath: artifactResult?.runPath }).catch(() => undefined);
      } else if ((reconciled === "committed_failed" || reconciled === "committed_done") && artifactResult) {
        await dependencies.promoteStagedArtifact(artifactResult).catch((promoteError) => {
          console.error(JSON.stringify({
            level: "error",
            event: "plan_artifact_promote_failed",
            taskId: id,
            diagnosticId,
            message: diagnosticText(promoteError instanceof Error ? promoteError.message : String(promoteError)),
          }));
        });
        dependencies.enqueueArtifact(artifactResult);
      }
      console.error(JSON.stringify({
        level: "error",
        event: "plan_task_failure_finalize_error",
        taskId: id,
        attempt: attempts,
        diagnosticId,
        reconciled,
        message: diagnosticText(failureFinalizeError instanceof Error ? failureFinalizeError.message : String(failureFinalizeError)),
      }));
      return null;
    }
    committedOrAbandoned = true;
    stopRenewLoop();

    if (!commit.committed) {
      leaseLost = true;
      await dependencies.discardStagedArtifact({ diagnosticId, runPath: artifactResult?.runPath }).catch(() => undefined);
      return null;
    }

    if (artifactResult) {
      await dependencies.promoteStagedArtifact(artifactResult).catch((promoteError) => {
        console.error(JSON.stringify({
          level: "error",
          event: "plan_artifact_promote_failed",
          taskId: id,
          diagnosticId,
          message: diagnosticText(promoteError instanceof Error ? promoteError.message : String(promoteError)),
        }));
      });
      dependencies.enqueueArtifact(artifactResult);
    }

    const diagnostic = makeDiagnostic({
      code: errorCode,
      status: error instanceof PublicApiError ? error.status : 500,
      route: "worker/plan",
      requestId: diagnosticId,
      reason: diagnosticReason,
      diagnosticId,
      error,
      durationMs: workerDurationMs,
    });
    persistDiagnostic(diagnostic);
    console.error(JSON.stringify({
      ...diagnostic,
      level: "error",
      event: "plan_task_failed",
      taskId: id,
      diagnosticId,
      errorCode,
      message: diagnosticReason,
      cause: diagnosticCause,
      errorType: error instanceof Error ? error.name : typeof error,
    }));
    return solverDurationMs === null ? null : Math.max(1, solverDurationMs);
  } finally {
    stopRenewLoop();
    const workerDurationMs = Math.round(performance.now() - workerStartedAt);
    console.log(JSON.stringify({
      level: "info",
      event: "plan_task_timing",
      taskId: id,
      attempt: attempts,
      leaseLost,
      serveLane,
      source: taskSource,
      solverDurationMs,
      workerDurationMs,
      workerOutsideSolverMs: solverDurationMs === null ? null : Math.max(0, workerDurationMs - solverDurationMs),
    }));
  }
}

type DispatcherState = {
  inFlight: number;
  serviceTimeEwmaMs: number | null;
};

export function createPlanWorkerWakeSignal() {
  let pending = false;
  let waiter: (() => void) | null = null;
  return {
    notify() {
      pending = true;
      const wake = waiter;
      waiter = null;
      wake?.();
    },
    async wait(timeoutMs: number) {
      if (pending) {
        pending = false;
        return;
      }
      await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish = () => {
          if (timer) clearTimeout(timer);
          if (waiter === finish) waiter = null;
          pending = false;
          resolve();
        };
        waiter = finish;
        timer = setTimeout(finish, Math.max(0, timeoutMs));
      });
    },
  };
}

type PlanWorkerDispatcherDependencies = {
  claim: typeof claimNextPlanTask;
  execute: typeof executePlanTask;
  idlePollMs: number;
  workerId?: string;
};

export async function runPlanWorkerDispatcher(input: {
  isShuttingDown: () => boolean;
  state: DispatcherState;
  wake: ReturnType<typeof createPlanWorkerWakeSignal>;
}, dependencies: PlanWorkerDispatcherDependencies = {
  claim: claimNextPlanTask,
  execute: executePlanTask,
  idlePollMs: 2_000,
}): Promise<void> {
  const laneLoads = Array.from({ length: PLAN_TASK_WORKER_CONCURRENCY }, () => 0);
  const executions = new Set<Promise<void>>();
  const capacity = PLAN_TASK_WORKER_CONCURRENCY * PLAN_TASK_PIPELINE_DEPTH;

  while (!input.isShuttingDown()) {
    let claimedAny = false;
    while (!input.isShuttingDown() && executions.size < capacity) {
      const minimumLaneLoad = Math.min(...laneLoads);
      const serveLane = minimumLaneLoad < PLAN_TASK_PIPELINE_DEPTH
        ? laneLoads.findIndex((load) => load === minimumLaneLoad)
        : -1;
      if (serveLane < 0) break;
      let task: ClaimedPlanTask | null;
      try {
        task = await dependencies.claim(dependencies.workerId);
      } catch (error) {
        console.error("[plan-worker] dispatcher claim failed:", error);
        break;
      }
      if (!task) break;
      claimedAny = true;
      laneLoads[serveLane] += 1;
      input.state.inFlight = executions.size + 1;
      const execution = dependencies.execute(task, serveLane)
        .then((serviceTimeMs) => {
          if (serviceTimeMs === null) return;
          input.state.serviceTimeEwmaMs = input.state.serviceTimeEwmaMs === null
            ? serviceTimeMs
            : Math.round(input.state.serviceTimeEwmaMs * 0.8 + serviceTimeMs * 0.2);
        })
        .catch((error) => console.error(`[plan-worker] lane=${serveLane} unexpected task error:`, error))
        .finally(() => {
          laneLoads[serveLane] -= 1;
          executions.delete(execution);
          input.state.inFlight = executions.size;
          input.wake.notify();
        });
      executions.add(execution);
      console.log(`[plan-worker] lane=${serveLane} executing task ${task.id} attempt=${task.attempts} inFlight=${executions.size}`);
    }
    if (!claimedAny) await input.wake.wait(dependencies.idlePollMs);
  }
  await Promise.allSettled(executions);
}

export type RunPlanWorkerOptions = {
  resumePendingArtifacts?: typeof resumePendingPlanArtifactFinalizations;
  waitForArtifactFinalizers?: typeof waitForPlanArtifactFinalizers;
  listenForTasks?: typeof listenForPlanTaskAvailability;
  shutdownBudgetMs?: number;
};

export async function runPlanWorker(options: RunPlanWorkerOptions = {}): Promise<void> {
  const resumePendingArtifacts = options.resumePendingArtifacts ?? resumePendingPlanArtifactFinalizations;
  const waitForFinalizers = options.waitForArtifactFinalizers ?? waitForPlanArtifactFinalizers;
  const listenForTasks = options.listenForTasks ?? listenForPlanTaskAvailability;
  const shutdownBudgetMs = Math.max(0, options.shutdownBudgetMs ?? 30_000);
  const releaseSha = process.env.APP_RELEASE_SHA?.trim() ?? "";
  if (!/^[0-9a-f]{40}$/.test(releaseSha)) throw new Error("APP_RELEASE_SHA must be a full lowercase Git commit SHA.");
  await assertPlanArtifactStorageReady();

  const workerId = createWorkerInstanceId();
  const startedAt = new Date();
  const solverHealth = await getHealth();
  if (!solverHealth.cliReady) {
    throw new Error(`HTTP solver backend is not ready: ${solverHealth.solver?.error ?? "unknown reason"}`);
  }
  const recovery = await recoverStaleRunningTasks(startedAt);
  await cleanupExpiredPlanTasks(startedAt);
  const dispatcherState: DispatcherState = { inFlight: 0, serviceTimeEwmaMs: null };
  const wake = createPlanWorkerWakeSignal();
  await recordPlanWorkerHeartbeat({
    workerId,
    releaseSha,
    startedAt,
    solverLanes: PLAN_TASK_WORKER_CONCURRENCY,
    pipelineDepth: PLAN_TASK_PIPELINE_DEPTH,
    inFlight: 0,
  });
  console.log(`[plan-worker] started worker=${workerId} release=${releaseSha} solverLanes=${PLAN_TASK_WORKER_CONCURRENCY} pipelineDepth=${PLAN_TASK_PIPELINE_DEPTH} capacity=${PLAN_TASK_WORKER_CONCURRENCY * PLAN_TASK_PIPELINE_DEPTH} recovered=${recovery.recovered} failed=${recovery.failed}`);

  let shuttingDown = false;
  let shutdownSignalAt: number | null = null;
  let shutdownBudgetTimer: ReturnType<typeof setTimeout> | null = null;
  const recoveryScanAbortController = new AbortController();
  const triggerRecoveryBudgetExpiry = () => {
    if (!recoveryScanAbortController.signal.aborted) {
      recoveryScanAbortController.abort(new Error("Worker shutdown budget exceeded."));
    }
  };
  const beginShutdown = () => {
    shuttingDown = true;
    if (shutdownSignalAt === null) {
      shutdownSignalAt = Date.now();
      if (shutdownBudgetMs === 0) {
        triggerRecoveryBudgetExpiry();
      } else {
        shutdownBudgetTimer = setTimeout(triggerRecoveryBudgetExpiry, shutdownBudgetMs);
        shutdownBudgetTimer.unref?.();
      }
    }
    wake.notify();
  };
  process.on("SIGINT", beginShutdown);
  process.on("SIGTERM", beginShutdown);

  let activeHeartbeat: Promise<void> | null = null;
  let activeCleanup: Promise<void> | null = null;
  let activeLeaseRecovery: Promise<void> | null = null;
  let activeArtifactRecovery: Promise<void> | null = null;
  const startArtifactRecoveryScan = (onResumed?: (resumedArtifacts: number) => void) => {
    if (shuttingDown || recoveryScanAbortController.signal.aborted || activeArtifactRecovery) {
      return activeArtifactRecovery;
    }
    const scan = Promise.resolve()
      .then(() => resumePendingArtifacts({ signal: recoveryScanAbortController.signal }))
      .then((resumedArtifacts) => {
        if (!recoveryScanAbortController.signal.aborted) {
          onResumed?.(resumedArtifacts);
        }
      })
      .catch((error) => {
        console.error(
          onResumed ? "[plan-worker] artifact recovery scan failed:" : "[plan-worker] periodic artifact recovery failed:",
          error,
        );
      })
      .finally(() => {
        if (activeArtifactRecovery === scan) activeArtifactRecovery = null;
      });
    activeArtifactRecovery = scan;
    return scan;
  };
  const heartbeatTimer = setInterval(() => {
    if (shuttingDown || activeHeartbeat) return;
    const task = recordPlanWorkerHeartbeat({
      workerId,
      releaseSha,
      startedAt,
      solverLanes: PLAN_TASK_WORKER_CONCURRENCY,
      pipelineDepth: PLAN_TASK_PIPELINE_DEPTH,
      inFlight: dispatcherState.inFlight,
      serviceTimeEwmaMs: dispatcherState.serviceTimeEwmaMs,
    })
      .catch((error) => console.error("[plan-worker] heartbeat failed:", error))
      .finally(() => {
        if (activeHeartbeat === task) activeHeartbeat = null;
      });
    activeHeartbeat = task;
  }, HEARTBEAT_INTERVAL_MS);
  const cleanupTimer = setInterval(() => {
    if (shuttingDown || activeCleanup) return;
    const task = cleanupExpiredPlanTasks()
      .then(() => undefined)
      .catch((error) => console.error("[plan-worker] cleanup failed:", error))
      .finally(() => {
        if (activeCleanup === task) activeCleanup = null;
      });
    activeCleanup = task;
  }, CLEANUP_INTERVAL_MS);
  const recoveryTimer = setInterval(() => {
    if (shuttingDown || activeLeaseRecovery) return;
    const task = recoverStaleRunningTasks()
      .then((res) => {
        if (res.recovered > 0) wake.notify();
      })
      .catch((error) => console.error("[plan-worker] lease recovery failed:", error))
      .finally(() => {
        if (activeLeaseRecovery === task) activeLeaseRecovery = null;
      });
    activeLeaseRecovery = task;
  }, LEASE_RECOVERY_INTERVAL_MS);
  const artifactRecoveryTimer = setInterval(() => {
    void startArtifactRecoveryScan();
  }, CLEANUP_INTERVAL_MS);
  heartbeatTimer.unref();
  cleanupTimer.unref();
  recoveryTimer.unref();
  artifactRecoveryTimer.unref();

  let stopListening: (() => Promise<void>) | null = null;
  try {
    void startArtifactRecoveryScan((resumedArtifacts) => {
      console.log(`[plan-worker] artifact recovery queued=${resumedArtifacts}`);
    });

    stopListening = await listenForTasks(() => wake.notify()).catch((error) => {
      console.error("[plan-worker] LISTEN unavailable; using 2s fallback polling:", error);
      return null;
    });

    await runPlanWorkerDispatcher({
      isShuttingDown: () => shuttingDown,
      state: dispatcherState,
      wake,
    }, {
      claim: claimNextPlanTask,
      execute: executePlanTask,
      idlePollMs: 2_000,
      workerId,
    });
  } finally {
    clearInterval(heartbeatTimer);
    clearInterval(cleanupTimer);
    clearInterval(recoveryTimer);
    clearInterval(artifactRecoveryTimer);
    await stopListening?.().catch(() => undefined);
    process.off("SIGINT", beginShutdown);
    process.off("SIGTERM", beginShutdown);
  }

  console.log("[plan-worker] shutting down");
  const shutdownStartedAt = shutdownSignalAt ?? Date.now();
  // 先等待在途恢复扫描把恢复包推入队列，再排空 finalizer 与关闭 PG 连接池；预算从收到信号起算。
  const backgroundCandidates: Array<Promise<void> | null> = [
    activeArtifactRecovery,
    activeHeartbeat,
    activeCleanup,
    activeLeaseRecovery,
  ];
  const backgroundTasks = backgroundCandidates.filter(
    (task): task is Promise<void> => task !== null,
  );
  let backgroundDrained = !recoveryScanAbortController.signal.aborted;
  if (backgroundTasks.length > 0 && backgroundDrained) {
    const remainingBeforeBackgroundMs = Math.max(0, shutdownBudgetMs - (Date.now() - shutdownStartedAt));
    if (remainingBeforeBackgroundMs === 0) {
      triggerRecoveryBudgetExpiry();
      backgroundDrained = false;
    } else {
      let budgetTimer: ReturnType<typeof setTimeout> | undefined;
      backgroundDrained = await Promise.race([
        Promise.allSettled(backgroundTasks).then(() => true),
        new Promise<false>((resolve) => {
          budgetTimer = setTimeout(() => resolve(false), remainingBeforeBackgroundMs);
        }),
      ]);
      if (budgetTimer) clearTimeout(budgetTimer);
    }
  }
  if (shutdownBudgetTimer) {
    clearTimeout(shutdownBudgetTimer);
    shutdownBudgetTimer = null;
  }
  if (!backgroundDrained) {
    triggerRecoveryBudgetExpiry();
  }
  const remainingBudgetMs = Math.max(0, shutdownBudgetMs - (Date.now() - shutdownStartedAt));
  const [executionUpdatesDrained, artifactsDrained] = await Promise.all([
    waitForPlanExecutionUpdates(remainingBudgetMs),
    waitForFinalizers(remainingBudgetMs),
  ]);
  if (!backgroundDrained || recoveryScanAbortController.signal.aborted) {
    console.warn("[plan-worker] background recovery tasks exceeded the 30s shutdown budget");
  }
  if (!executionUpdatesDrained) console.warn("[plan-worker] timing updates exceeded the 30s shutdown budget");
  if (!artifactsDrained) console.warn("[plan-worker] artifact finalizers exceeded the 30s shutdown budget; pending envelopes will resume on startup");
  await getDatabasePool().end().catch(() => undefined);
  console.log("[plan-worker] stopped");
}
