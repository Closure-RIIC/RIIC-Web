import { validateLayoutJson } from "@riic/arknights-domain/layout-validation";
import { assertOperbox } from "@riic/arknights-domain/operbox";
import { normalizePersistedPlanData } from "@riic/arknights-domain/persistence";
import { encodeRotationKey, isSubmittableRotationTiming } from "@riic/arknights-domain/rotation-settings";
import type { RotationTiming } from "@riic/arknights-domain/types";
import {
  assertFiammettaEnableCompatible,
  assertNoLegacyProtocolFields,
  assertPlanCollectionLimits,
  assertSameOrigin,
  createRequestId,
  enforceRateLimit,
  failureResponse,
  normalizeFiammettaEnable,
  planAccountAdmissionClass,
  PublicApiError,
  readJsonBody,
  requestClientIp,
  successResponse,
} from "@riic/platform-server/api-contract";
import { websiteSession as readWebsiteSession } from "@riic/platform-server/auth";
import { requireWebsiteSession } from "@riic/platform-server/auth/authorization";
import { isAccountCloudSyncEnabled, isPlanTaskQueueEnabled, planCacheHmacKey, workspaceMasterKeys } from "@riic/platform-server/business-config";
import { accountDataConsent } from "@riic/platform-server/data-consent";
import { getPlanCacheSolverIdentity, getSampleOperbox } from "@riic/platform-server/infra";
import { assertUniqueOperboxIdentities } from "@riic/platform-server/plan-solver-input";
import {
  commitPlanCacheHitBestEffort,
  lookupPlanCache,
} from "@riic/platform-server/plan-cache";
import { planAccessMode } from "@/server/plan-access";
import { publicPlanSha256, resolveSavedPlanCalculationContext } from "@riic/platform-server/plan-result-binding";
import { safeDisplayName, sanitizePublicPlanOutput } from "@riic/platform-server/public-plan";
import { activeSklandAccount, readSklandAccountStore } from "@riic/platform-server/skland/http";
import { sklandDataOwnerTag } from "@riic/platform-server/skland/session";
import {
  createPlanTask,
  currentPlanTaskEtaSeconds,
  planQueuePosition,
  planSelectionPoolSize,
  planTaskIpHmac,
} from "@/server/plan-task";
import { planOperboxContentHmac } from "@riic/platform-server/workspace-crypto";
import { validateSavedPlanCalculationContext } from "@riic/platform-server/workspace-payload";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";


type SubmitBody = {
  layout?: BaseBlueprint;
  operbox?: OperBoxEntry[];
  sourceName?: unknown;
  rotation?: unknown;
  boxSource?: unknown;
  fiammetta_enable?: unknown;
  supportCombinationsEnable?: unknown;
};

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ((error as { code?: unknown }).code === "23505") return true;
  return isUniqueViolation((error as { cause?: unknown }).cause);
}

export async function POST(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSameOrigin(request);
    const ip = requestClientIp(request);
    // 登录账号在持久化队列中按账号优先限流；这里仅保留共享出口 IP 的高位防滥用上限。
    enforceRateLimit("plan-submit", ip, 1_000, 10 * 60_000, "AIC-PLAN-3007");

    const body = await readJsonBody(request, 2 * 1024 * 1024) as SubmitBody | null;
    if (!body) throw new PublicApiError("AIC-REQ-1001");
    assertNoLegacyProtocolFields(body);

    let session: Awaited<ReturnType<typeof readWebsiteSession>> | null = null;
    if (planAccessMode(body.boxSource, body.operbox !== undefined) === "trusted-sample") {
      const sample = await getSampleOperbox();
      body.operbox = sample.operbox as OperBoxEntry[];
      body.sourceName = sample.sourceName;
      session = await readWebsiteSession(request).catch(() => null);
    } else {
      session = await requireWebsiteSession(request);
    }

    const layoutErrors = validateLayoutJson(body.layout);
    if (layoutErrors.length || !body.layout) {
      throw new PublicApiError("AIC-LAYOUT-1201", {
        fieldErrors: (layoutErrors.length ? layoutErrors : ["布局格式无效。"]).map((message) => ({
          path: "layout",
          code: "invalid_layout",
          message,
        })),
      });
    }
    if (!Array.isArray(body.operbox)) {
      throw new PublicApiError("AIC-BOX-1101", {
        fieldErrors: [{ path: "operbox", code: "invalid_operbox", message: "干员数据需要是数组。" }],
      });
    }

    let rotation: RotationTiming = "abc_12_6_6";
    if (body.rotation !== undefined) {
      if (!isSubmittableRotationTiming(body.rotation)) {
        throw new PublicApiError("AIC-PLAN-3001", {
          fieldErrors: [{
            path: "rotation",
            code: "invalid_rotation",
            message: "换班参数不在当前求解器支持范围内。",
          }],
        });
      }
      rotation = body.rotation;
    }
    if (body.supportCombinationsEnable !== undefined && typeof body.supportCombinationsEnable !== "boolean") {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "supportCombinationsEnable",
          code: "invalid_support_combinations_enable",
          message: "supportCombinationsEnable 必须是布尔值。",
        }],
      });
    }
    const supportCombinationsEnable = body.supportCombinationsEnable === true;
    const fiammettaEnable = normalizeFiammettaEnable(body.fiammetta_enable);
    // 自定义时长没有 named profile 语义，菲亚兼容性只对 named profile 检查。
    if (typeof rotation === "string") assertFiammettaEnableCompatible(fiammettaEnable, rotation);
    // 私有记录、缓存键与日志只接受字符串：自定义时长编码成 custom_zb_16_8 一类的
    // 键，既能区分不同时长，也能无损还原。求解请求仍发送 body.rotation 对象。
    const rotationKey = encodeRotationKey(rotation);
    assertPlanCollectionLimits(body.operbox.length, body.layout.rooms.length, body.sourceName);

    let operbox: OperBoxEntry[];
    try {
      operbox = assertOperbox(body.operbox);
      if (body.boxSource !== "skland") {
        assertUniqueOperboxIdentities(body.operbox as OperBoxEntry[]);
      }
    } catch (error) {
      throw new PublicApiError("AIC-BOX-1101", {
        fieldErrors: [{
          path: "operbox",
          code: "invalid_operbox_entry",
          message: error instanceof Error ? error.message : "干员数据包含无效记录。",
        }],
        cause: error,
      });
    }

    const sourceName = safeDisplayName(body.sourceName, "已导入的干员数据");
    const sourceType = body.boxSource === "skland" ? "skland" : body.boxSource === "sample" ? "sample" : "maa";
    const userId = session?.user?.id ?? null;
    const cacheReferenceUserId = sourceType === "sample" ? null : userId;
    let dataOwnerTag: string | null = null;
    if (body.boxSource === "skland") {
      const account = activeSklandAccount(await readSklandAccountStore(userId ?? undefined, request.headers));
      if (account) dataOwnerTag = sklandDataOwnerTag(account.session.userId);
    }

    const calculationContext = validateSavedPlanCalculationContext({
      presetLabel: body.layout.template,
      layout: body.layout,
      // 计算上下文只接受换班方式的字符串形式，自定义时长用编码后的 key。
      rotationProfile: rotationKey,
      fiammettaEnabled: fiammettaEnable,
    });
    if (!calculationContext) throw new PublicApiError("AIC-LAYOUT-1201");

    let operboxContentHmac: string | null = null;
    let operboxHmacKeyVersion: string | null = null;
    if (userId && sourceType === "maa" && isAccountCloudSyncEnabled()) {
      try {
        if ((await accountDataConsent(userId)).current) {
          const { activeVersion, keys } = workspaceMasterKeys();
          const activeKey = keys.get(activeVersion);
          if (!activeKey) throw new Error("Active workspace key is unavailable.");
          operboxContentHmac = planOperboxContentHmac({ userId, operbox, masterKey: activeKey });
          operboxHmacKeyVersion = activeVersion;
        }
      } catch {
        console.error(JSON.stringify({ level: "error", event: "plan_operbox_binding_skipped", requestId }));
      }
    }

    const cacheSolver = await getPlanCacheSolverIdentity();
    if (cacheSolver) {
      for (let cacheAttempt = 0; cacheAttempt < 2; cacheAttempt += 1) {
        const cache = await lookupPlanCache({
          layout: body.layout,
          operbox,
          sourceType,
          sourceName,
          rotation: rotationKey,
          fiammettaEnable,
          supportCombinationsEnable,
          solver: cacheSolver,
        });
        if (cache.kind !== "hit") break;
        const sanitizedHit = sanitizePublicPlanOutput(cache.result, { rotationKey });
        const persistedResult = sanitizedHit
          ? normalizePersistedPlanData(sanitizedHit, rotationKey)
          : null;
        if (!sanitizedHit || !persistedResult) throw new PublicApiError("AIC-SYS-5000");
        const savedPlanContext = operboxContentHmac && operboxHmacKeyVersion
          ? resolveSavedPlanCalculationContext(calculationContext, persistedResult)
          : null;
        const hitStatus = await commitPlanCacheHitBestEffort({
          cacheKeyHmac: cache.keyHmac,
          expectedCacheVersion: cache.cacheVersion,
          diagnosticId: sanitizedHit.diagnosticId,
          cacheReferenceUserId,
          runRecord: {
            diagnosticId: sanitizedHit.diagnosticId,
            userId,
            dataOwnerTag,
            sourceType,
            status: "success",
            layoutTemplate: body.layout.template,
            roomCount: body.layout.rooms.length,
            operatorCount: operbox.length,
            rotation: rotationKey,
            fiammettaEnable,
            durationMs: sanitizedHit.durationMs,
            executionSource: "cache",
            solver: cacheSolver,
            artifact: null,
            calculationContext: savedPlanContext,
            publicResultSha256: savedPlanContext ? publicPlanSha256(persistedResult) : null,
            operboxContentHmac: savedPlanContext ? operboxContentHmac : null,
            operboxHmacKeyVersion: savedPlanContext ? operboxHmacKeyVersion : null,
          },
        });
        if (hitStatus === "cache_invalidated") {
          continue;
        }
        if (hitStatus !== "committed") {
          if (session?.user?.id && isPlanTaskQueueEnabled()) {
            break;
          }
          throw new PublicApiError("AIC-PLAN-3001", { message: "排班缓存暂不可用，请稍后重试。" });
        }
        return successResponse({ status: "done", result: sanitizedHit }, requestId);
      }
    }

    if (!session?.user?.id) {
      throw new PublicApiError("AIC-AUTH-2008", {
        message: "请登录网站账号后再发起新的排班计算；未登录仍可使用已有缓存。",
      });
    }
    if (!isPlanTaskQueueEnabled()) throw new PublicApiError("AIC-PLAN-3001");

    let task;
    try {
      task = await createPlanTask({
        userId: session.user.id,
        accountClass: planAccountAdmissionClass(session.user),
        requestIpHmac: planTaskIpHmac(ip, planCacheHmacKey()),
        payload: {
          layout: body.layout,
          operbox,
          sourceName,
          sourceType,
          rotation: rotationKey,
          fiammettaEnable,
          supportCombinationsEnable: body.supportCombinationsEnable === true,
          layoutTemplate: body.layout.template,
          roomCount: body.layout.rooms.length,
          operatorCount: operbox.length,
          dataOwnerTag,
          calculationContext,
          operboxContentHmac,
          operboxHmacKeyVersion,
          cacheReferenceUserId,
        },
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new PublicApiError("AIC-PLAN-3005");
      throw error;
    }

    if (task.status === "buffered") {
      return successResponse({
        taskId: task.id,
        status: "buffered",
        selectionPoolSize: await planSelectionPoolSize(),
      }, requestId);
    }
    const queuePosition = await planQueuePosition(task.id);
    return successResponse({
      taskId: task.id,
      status: "pending",
      queuePosition,
      etaSeconds: await currentPlanTaskEtaSeconds(queuePosition),
    }, requestId);
  } catch (error) {
    return failureResponse(error, requestId, "/api/tasks", startedAt, "AIC-SYS-5000", request);
  }
}
