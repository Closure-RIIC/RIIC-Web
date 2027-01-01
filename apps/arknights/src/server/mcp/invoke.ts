import "@tanstack/react-start/server-only";

import {
  PublicApiError,
  readJsonBody,
} from "@riic/platform-server/api-contract";
import {
  isMcpToolName,
  MCP_ENDPOINT_NAMES,
  mcpEndpointMetricName,
  MCP_TOOL_CATALOG_BY_NAME,
  MCP_TOOL_NAMES,
  type McpApiPolicy,
  type McpConcurrencyLimitConfig,
  type McpEndpointName,
  type McpMetricApiName,
  type McpToolName,
} from "../../mcp-policy.ts";
import {
  BillingError,
  chargeMcpTool,
  completeMcpToolCharge,
  McpIdempotencyConflictError,
  recordFreeMcpToolUsage,
  refundFailedAgentTool,
  type BillingWalletView,
} from "../billing/service.ts";
import type { AuthenticatedMcpCaller } from "./api-keys.ts";
import {
  MCP_GATEWAY_CLIENT_IP_HEADER,
  MCP_GATEWAY_SECRET_HEADER,
  resolveMcpClientIp,
  resolveVerifiedMcpClientIp,
} from "./client-ip.ts";
import { withMcpDbBudget, withMcpDbPriorityBudget } from "./db-gate.ts";
import {
  recordMcpApiError,
  recordMcpApiRejected,
  recordMcpApiRequestStart,
  type McpLiveConcurrencyItem,
} from "./metrics.ts";
import { enforceMcpRateLimit } from "./rate-limit.ts";
import {
  defaultMcpToolDependencies,
  getMcpToolDefinition,
  type McpToolDependencies,
} from "./tools.ts";
import { getMcpWalletReadOnly } from "./wallet-read.ts";

export {
  MCP_GATEWAY_CLIENT_IP_HEADER,
  MCP_GATEWAY_SECRET_HEADER,
  resolveMcpClientIp,
  resolveVerifiedMcpClientIp,
};

const REGULAR_BODY_LIMIT_BYTES = 64 * 1024;
const OPERBOX_BODY_LIMIT_BYTES = 512 * 1024;
const IDEMPOTENCY_KEY_PATTERN = /^[\w:-]{16,128}$/;

type ApiConcurrencyBucket = {
  global: number;
  byUser: Map<string, number>;
};

type ConcurrencyState = {
  buckets: Map<string, ApiConcurrencyBucket>;
  totalInFlight: number;
};

const concurrencyGlobal = globalThis as typeof globalThis & { __aicMcpConcurrency?: ConcurrencyState };
function getConcurrencyState(): ConcurrencyState {
  if (!concurrencyGlobal.__aicMcpConcurrency || !concurrencyGlobal.__aicMcpConcurrency.buckets) {
    concurrencyGlobal.__aicMcpConcurrency = { buckets: new Map(), totalInFlight: 0 };
  }
  if (typeof concurrencyGlobal.__aicMcpConcurrency.totalInFlight !== "number") {
    concurrencyGlobal.__aicMcpConcurrency.totalInFlight = 0;
  }
  return concurrencyGlobal.__aicMcpConcurrency;
}

/** Test helper to clear in-memory per-API concurrency slots between isolated runs. */
export function resetMcpConcurrencyState(): void {
  const state = getConcurrencyState();
  state.buckets.clear();
  state.totalInFlight = 0;
}

/** Current total in-flight Open API requests across all endpoints and tools. */
export function getLiveMcpTotalInFlight(): number {
  return getConcurrencyState().totalInFlight;
}

/** Snapshot currently active in-flight concurrency slots per API for admin monitoring. */
export function getLiveMcpConcurrencySnapshot(): McpLiveConcurrencyItem[] {
  const state = getConcurrencyState();
  const items: McpLiveConcurrencyItem[] = [];
  for (const [bucketKey, bucket] of state.buckets.entries()) {
    if (bucket.global <= 0) continue;
    const apiName = bucketKey.startsWith("tool:")
      ? (bucketKey.slice("tool:".length) as McpMetricApiName)
      : (bucketKey as McpMetricApiName);
    items.push({
      apiName,
      activeGlobal: bucket.global,
      activeUsers: bucket.byUser.size,
    });
  }
  return items;
}

function isMcpRejectionError(error: unknown): boolean {
  return error instanceof PublicApiError && (
    error.status === 429
    || error.code === "AIC-RATE-6001"
    || error.code === "AIC-PLAN-3002"
    || error.code === "AIC-PLAN-3005"
    || error.code === "AIC-PLAN-3006"
  );
}

async function runTrackedMcpDbBudget<T>(
  metricName: McpMetricApiName,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await withMcpDbBudget(fn);
  } catch (error) {
    if (isMcpRejectionError(error)) {
      recordMcpApiRejected(metricName);
    }
    throw error;
  }
}

function enforceTrackedRateLimit(
  metricName: McpMetricApiName,
  bucket: string,
  subject: string,
  limit: number,
  windowMs: number,
  errorCode: "AIC-RATE-6001" | "AIC-PLAN-3006",
): void {
  try {
    enforceMcpRateLimit(bucket, subject, limit, windowMs, errorCode);
  } catch (error) {
    recordMcpApiRejected(metricName);
    throw error;
  }
}

function acquirePerApiSlot(input: {
  bucketKey: string;
  metricName: McpMetricApiName;
  userId: string;
  limits: McpConcurrencyLimitConfig;
  isSolve: boolean;
}): () => void {
  const state = getConcurrencyState();
  let bucket = state.buckets.get(input.bucketKey);
  if (!bucket) {
    bucket = { global: 0, byUser: new Map() };
    state.buckets.set(input.bucketKey, bucket);
  }
  const userCurrent = bucket.byUser.get(input.userId) ?? 0;
  if (userCurrent >= input.limits.maxConcurrentPerUser) {
    recordMcpApiRejected(input.metricName);
    if (input.isSolve) {
      throw new PublicApiError("AIC-PLAN-3005", {
        message: `当前账号已有 ${userCurrent} 个排班求解在执行中（上限 ${input.limits.maxConcurrentPerUser}），请等待完成后再试。`,
      });
    }
    throw new PublicApiError("AIC-RATE-6001", {
      message: `当前接口并发请求过多（单账号上限 ${input.limits.maxConcurrentPerUser}），请稍后重试。`,
      retryAfter: 2,
    });
  }
  if (bucket.global >= input.limits.maxConcurrentGlobal) {
    recordMcpApiRejected(input.metricName);
    if (input.isSolve) {
      throw new PublicApiError("AIC-PLAN-3002", {
        message: "外部排班通道繁忙，请稍后重试。",
        retryAfter: 5,
      });
    }
    throw new PublicApiError("AIC-RATE-6001", {
      message: "当前接口全站并发已满，请稍后重试。",
      retryAfter: 2,
    });
  }
  bucket.byUser.set(input.userId, userCurrent + 1);
  bucket.global += 1;
  state.totalInFlight += 1;
  recordMcpApiRequestStart(input.metricName, bucket.global);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const nextUser = (bucket.byUser.get(input.userId) ?? 1) - 1;
    if (nextUser <= 0) bucket.byUser.delete(input.userId);
    else bucket.byUser.set(input.userId, nextUser);
    bucket.global = Math.max(0, bucket.global - 1);
    state.totalInFlight = Math.max(0, state.totalInFlight - 1);
    if (bucket.global === 0 && bucket.byUser.size === 0) {
      state.buckets.delete(input.bucketKey);
    }
  };
}

/** Per-endpoint enablement, IP fallback, rate-limit, and concurrency guard for /api/mcp/v1/account & /tools. */
export async function withMcpEndpointGuard<T>(
  endpoint: McpEndpointName,
  request: Request,
  caller: AuthenticatedMcpCaller,
  run: () => Promise<T>,
): Promise<T> {
  const endpointPolicy = caller.policy.endpoints[endpoint];
  if (!endpointPolicy.enabled) {
    throw new PublicApiError("AIC-AUTH-2007", { message: `接口 /api/v1/${endpoint} 当前已暂停服务。` });
  }
  const metricName = mcpEndpointMetricName(endpoint);
  const guards = caller.policy.globalGuards;
  if (guards.ipFallbackEnabled) {
    const verifiedIp = resolveVerifiedMcpClientIp(request);
    if (verifiedIp) {
      enforceTrackedRateLimit(metricName, "mcp:ip", verifiedIp, guards.ipFallbackPerMin, 60_000, "AIC-RATE-6001");
    }
  }
  enforceTrackedRateLimit(
    metricName,
    `mcp:endpoint:${endpoint}`,
    caller.userId,
    endpointPolicy.rateLimitCount,
    endpointPolicy.rateLimitWindowSeconds * 1000,
    "AIC-RATE-6001",
  );
  const release = acquirePerApiSlot({
    bucketKey: `endpoint:${endpoint}`,
    metricName,
    userId: caller.userId,
    limits: endpointPolicy,
    isSolve: false,
  });
  try {
    return await run();
  } catch (error) {
    if (isMcpRejectionError(error)) {
      recordMcpApiRejected(metricName);
    } else {
      recordMcpApiError(metricName);
    }
    throw error;
  } finally {
    release();
  }
}

function parseIdempotencyHeader(request: Request): string | null {
  const raw = request.headers.get("idempotency-key")?.trim();
  if (!raw) return null;
  if (!IDEMPOTENCY_KEY_PATTERN.test(raw)) {
    throw new PublicApiError("AIC-REQ-1001", {
      message: "Idempotency-Key 需为 16–128 位字母、数字、下划线、短横线或冒号。",
    });
  }
  return raw;
}

function normalizeExecutionError(error: unknown, toolName: McpToolName): PublicApiError {
  if (error instanceof PublicApiError) return error;
  const rawMessage = error instanceof Error ? error.message : "";
  if (
    (rawMessage.includes("知识") || rawMessage.includes("任务指引"))
    && (rawMessage.includes("暂不可用") || rawMessage.includes("不可用"))
  ) {
    return new PublicApiError("AIC-DATA-8002", {
      message: rawMessage,
      cause: error,
    });
  }
  if (toolName === "solve_schedule") {
    return new PublicApiError("AIC-PLAN-3004", { cause: error });
  }
  return new PublicApiError("AIC-SYS-5000", {
    message: "工具执行失败，本次扣费（如有）已自动退还。",
    cause: error,
  });
}

export interface McpInvokeRuntimeDeps {
  toolDeps: McpToolDependencies;
  getWallet: (userId: string) => Promise<BillingWalletView>;
  chargeMcpTool: typeof chargeMcpTool;
  completeMcpToolCharge: typeof completeMcpToolCharge;
  recordFreeMcpToolUsage: typeof recordFreeMcpToolUsage;
  refundFailedAgentTool: typeof refundFailedAgentTool;
}

const defaultInvokeDeps: McpInvokeRuntimeDeps = {
  toolDeps: defaultMcpToolDependencies,
  getWallet: getMcpWalletReadOnly,
  chargeMcpTool,
  completeMcpToolCharge,
  recordFreeMcpToolUsage,
  refundFailedAgentTool,
};

export interface McpInvokeResponse {
  tool: McpToolName;
  result: Record<string, unknown>;
  billing: {
    chargedPoints: number;
    usageId: string | null;
    remainingPoints: number;
  };
}

export function buildMcpAccountLimitsView(policy: McpApiPolicy, hasBalance: boolean) {
  return {
    rateLimitTier: hasBalance ? "paid" : "free_trial",
    endpoints: Object.fromEntries(
      MCP_ENDPOINT_NAMES.map((name) => {
        const entry = policy.endpoints[name];
        return [name, {
          enabled: entry.enabled,
          maxConcurrentPerUser: entry.maxConcurrentPerUser,
          rateLimitCount: entry.rateLimitCount,
          rateLimitWindowSeconds: entry.rateLimitWindowSeconds,
        }];
      }),
    ),
    tools: Object.fromEntries(
      MCP_TOOL_NAMES.map((name) => {
        const entry = policy.tools[name];
        return [name, {
          enabled: entry.enabled,
          points: entry.points,
          maxConcurrentPerUser: entry.maxConcurrentPerUser,
          rateLimitCount: entry.rateLimitCount,
          rateLimitWindowSeconds: entry.rateLimitWindowSeconds,
        }];
      }),
    ),
    ...(hasBalance ? {} : {
      zeroBalanceFreeCap: {
        perMin: policy.globalGuards.zeroBalanceFreePerMin,
        perHour: policy.globalGuards.zeroBalanceFreePerHour,
      },
    }),
  };
}

export async function invokeMcpTool(input: {
  request: Request;
  caller: AuthenticatedMcpCaller;
  toolName: string;
  requestId: string;
  deps?: Partial<McpInvokeRuntimeDeps>;
}): Promise<McpInvokeResponse> {
  const { request, caller, toolName, requestId } = input;
  const startedAt = performance.now();
  const runtimeDeps: McpInvokeRuntimeDeps = {
    ...defaultInvokeDeps,
    ...input.deps,
    toolDeps: {
      ...defaultMcpToolDependencies,
      ...input.deps?.toolDeps,
    },
  };

  if (!isMcpToolName(toolName)) {
    throw new PublicApiError("AIC-DATA-8004", { message: `未知工具：${toolName}。` });
  }
  const toolPolicy = caller.policy.tools[toolName];
  if (!toolPolicy.enabled) {
    throw new PublicApiError("AIC-AUTH-2007", { message: `工具 ${toolName} 当前已暂停服务。` });
  }

  const meta = MCP_TOOL_CATALOG_BY_NAME[toolName];
  const definition = getMcpToolDefinition(toolName);
  const clientIdempotencyKey = parseIdempotencyHeader(request);

  // 1. Parse and validate JSON input BEFORE rate-slot reservation or charging.
  const maxBytes = meta.supportsCustomOperbox ? OPERBOX_BODY_LIMIT_BYTES : REGULAR_BODY_LIMIT_BYTES;
  const rawBody = await readJsonBody(request, maxBytes);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new PublicApiError("AIC-REQ-1001", { message: "请求体须为包含 arguments 字段的 JSON 对象。" });
  }
  const rawArguments = (rawBody as { arguments?: unknown }).arguments ?? {};
  const parsedResult = definition.inputSchema.safeParse(rawArguments);
  if (!parsedResult.success) {
    throw new PublicApiError("AIC-REQ-1001", {
      message: "工具参数校验失败，请检查入参格式。",
      fieldErrors: parsedResult.error.issues.slice(0, 12).map((issue) => ({
        path: issue.path.map(String).join(".") || "arguments",
        code: issue.code,
        message: issue.message,
      })),
    });
  }

  // 2. Enforce global IP fallback + per-API rate limit + zero-balance free-tier cap + per-API concurrency.
  const guards = caller.policy.globalGuards;
  if (guards.ipFallbackEnabled) {
    const verifiedIp = resolveVerifiedMcpClientIp(request);
    if (verifiedIp) {
      enforceTrackedRateLimit(toolName, "mcp:ip", verifiedIp, guards.ipFallbackPerMin, 60_000, "AIC-RATE-6001");
    }
  }

  const isSolve = toolName === "solve_schedule";
  enforceTrackedRateLimit(
    toolName,
    `mcp:tool:${toolName}`,
    caller.userId,
    toolPolicy.rateLimitCount,
    toolPolicy.rateLimitWindowSeconds * 1000,
    isSolve ? "AIC-PLAN-3006" : "AIC-RATE-6001",
  );

  let walletSnapshot: BillingWalletView | null = null;
  if (toolPolicy.points === 0) {
    walletSnapshot = await runTrackedMcpDbBudget(toolName, () => runtimeDeps.getWallet(caller.userId));
    if (walletSnapshot.totalPoints <= 0) {
      enforceTrackedRateLimit(toolName, "mcp:free:zero:min", caller.userId, guards.zeroBalanceFreePerMin, 60_000, "AIC-RATE-6001");
      enforceTrackedRateLimit(toolName, "mcp:free:zero:hr", caller.userId, guards.zeroBalanceFreePerHour, 3_600_000, "AIC-RATE-6001");
    }
  }

  const releaseSlot = acquirePerApiSlot({
    bucketKey: `tool:${toolName}`,
    metricName: toolName,
    userId: caller.userId,
    limits: toolPolicy,
    isSolve,
  });

  let usageId: string | null = null;
  let chargedPoints = 0;
  let remainingPoints = walletSnapshot?.totalPoints ?? 0;

  try {
    const execCtx = {
      userId: caller.userId,
      requestId,
      deps: runtimeDeps.toolDeps,
    };

    // 3. Run tool pre-flight business validation BEFORE charging.
    const prepared = definition.prepare
      ? await definition.prepare(parsedResult.data, execCtx)
      : parsedResult.data;

    // 4. Charge atomically when points > 0 (bounded by MCP DB concurrency gate).
    const price = toolPolicy.points;
    if (price > 0) {
      const scopedIdempotencyKey = `mcp:${caller.userId}:${toolName}:${clientIdempotencyKey ?? requestId}`;
      try {
        const charge = await runTrackedMcpDbBudget(toolName, () => runtimeDeps.chargeMcpTool({
          userId: caller.userId,
          apiKeyId: caller.apiKey.id,
          apiKeyName: caller.apiKey.name,
          apiKeyPrefix: caller.apiKey.keyPrefix,
          toolName,
          points: price,
          idempotencyKey: scopedIdempotencyKey,
          requestId,
        }));
        usageId = charge.usageId;
        chargedPoints = charge.charged;
        remainingPoints = charge.wallet.totalPoints;
      } catch (error) {
        if (error instanceof BillingError && error.code === "insufficient_points") {
          throw new PublicApiError("AIC-BILLING-4101", { message: error.message, cause: error });
        }
        if (error instanceof McpIdempotencyConflictError) {
          throw new PublicApiError("AIC-PLAN-3005", { message: error.message, cause: error });
        }
        throw error;
      }
    } else if (!walletSnapshot) {
      walletSnapshot = await runTrackedMcpDbBudget(toolName, () => runtimeDeps.getWallet(caller.userId));
      remainingPoints = walletSnapshot.totalPoints;
    }

    // 5. Execute tool; auto-refund ONLY when tool execution itself fails.
    let result: Record<string, unknown>;
    try {
      result = await definition.execute(prepared, execCtx);
    } catch (error) {
      if (isMcpRejectionError(error)) {
        recordMcpApiRejected(toolName);
      } else {
        recordMcpApiError(toolName);
      }
      if (usageId) {
        const refundUsageId = usageId;
        await withMcpDbPriorityBudget(() => runtimeDeps.refundFailedAgentTool(refundUsageId)).catch((refundError) => {
          console.error(JSON.stringify({
            level: "error",
            event: "mcp_tool_refund_failed",
            requestId,
            userId: caller.userId,
            usageId,
            tool: toolName,
            error: refundError instanceof Error ? refundError.message : String(refundError),
          }));
        });
      }
      console.log(JSON.stringify({
        level: "warn",
        event: "mcp_tool_call",
        requestId,
        userId: caller.userId,
        apiKeyId: caller.apiKey.id,
        tool: toolName,
        category: meta.category,
        chargedPoints: 0,
        refunded: Boolean(usageId),
        failed: true,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      }));
      throw normalizeExecutionError(error, toolName);
    }

    // 6. Finalize charge settlement independently so a transient DB hiccup after
    //    the tool has already succeeded NEVER falsely refunds the caller.
    if (usageId) {
      const settledUsageId = usageId;
      try {
        await withMcpDbPriorityBudget(() => runtimeDeps.completeMcpToolCharge(settledUsageId));
      } catch (firstError) {
        try {
          await new Promise((resolve) => setTimeout(resolve, 100));
          await withMcpDbPriorityBudget(() => runtimeDeps.completeMcpToolCharge(settledUsageId));
        } catch (retryError) {
          console.error(JSON.stringify({
            level: "error",
            event: "mcp_tool_settlement_failed",
            requestId,
            userId: caller.userId,
            apiKeyId: caller.apiKey.id,
            usageId,
            tool: toolName,
            chargedPoints,
            firstError: firstError instanceof Error ? firstError.message : String(firstError),
            retryError: retryError instanceof Error ? retryError.message : String(retryError),
          }));
        }
      }
    } else {
      void withMcpDbBudget(() => runtimeDeps.recordFreeMcpToolUsage({
        userId: caller.userId,
        apiKeyId: caller.apiKey.id,
        apiKeyName: caller.apiKey.name,
        apiKeyPrefix: caller.apiKey.keyPrefix,
        toolName,
        requestId,
      })).catch(() => undefined);
    }

    console.log(JSON.stringify({
      level: "info",
      event: "mcp_tool_call",
      requestId,
      userId: caller.userId,
      apiKeyId: caller.apiKey.id,
      tool: toolName,
      category: meta.category,
      chargedPoints,
      failed: false,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    }));
    return {
      tool: toolName,
      result,
      billing: {
        chargedPoints,
        usageId,
        remainingPoints,
      },
    };
  } finally {
    releaseSlot();
  }
}
