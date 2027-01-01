import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import type { OperBoxEntry } from "@riic/arknights-domain/types";
import { enforceRateLimit, PublicApiError } from "@riic/platform-server/api-contract";
import { defaultMcpApiPolicy } from "../../mcp-policy.ts";
import { BillingError, McpIdempotencyConflictError, type BillingWalletView } from "../billing/service.ts";
import type { AuthenticatedMcpCaller } from "./api-keys.ts";
import {
  getMcpDbGateSnapshot,
  resetMcpDbGateState,
  withMcpDbBudget,
  withMcpDbPriorityBudget,
} from "./db-gate.ts";
import { mcpFailureResponse, resetMcpFailureLogState } from "./http-response.ts";
import {
  buildMcpAccountLimitsView,
  getLiveMcpConcurrencySnapshot,
  getLiveMcpTotalInFlight,
  invokeMcpTool,
  MCP_GATEWAY_CLIENT_IP_HEADER,
  MCP_GATEWAY_SECRET_HEADER,
  resetMcpConcurrencyState,
  resolveMcpClientIp,
  resolveVerifiedMcpClientIp,
  withMcpEndpointGuard,
  type McpInvokeRuntimeDeps,
} from "./invoke.ts";
import { getPendingMcpApiMetrics, resetMcpApiMetricsState } from "./metrics.ts";
import {
  enforceMcpRateLimit,
  getMcpRateLimitBucketSize,
  resetMcpRateLimitState,
} from "./rate-limit.ts";

const sampleOperboxFixture = JSON.parse(
  await readFile(new URL("../../../../../fixtures/operbox_full_e2.json", import.meta.url), "utf8"),
) as OperBoxEntry[];

function makeCaller(overrides: Partial<AuthenticatedMcpCaller> = {}): AuthenticatedMcpCaller {
  const policy = defaultMcpApiPolicy({ MCP_API_ACCESS_MODE: "public" });
  return {
    userId: "user-mcp-test",
    isAdmin: false,
    emailVerified: true,
    accountCreatedAt: new Date("2025-01-01T00:00:00.000Z"),
    apiKey: {
      id: "key-1",
      name: "Test Key",
      keyPrefix: "riic_api_12345678",
      scopes: ["tools:invoke"],
      expiresAt: null,
    },
    policy,
    ...overrides,
  };
}

function makeWallet(totalPoints: number): BillingWalletView {
  return {
    paidPoints: totalPoints,
    monthlyPoints: 0,
    monthlyExpiresAt: null,
    totalPoints,
    reservedPoints: 0,
  };
}

function postJson(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://riic.test/api/v1/tools/test/invoke", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("invokeMcpTool never charges for unknown tools, disabled tools, invalid arguments, or pre-flight errors", async () => {
  resetMcpConcurrencyState();
  let chargeCalls = 0;
  const deps: Partial<McpInvokeRuntimeDeps> = {
    getWallet: async () => makeWallet(50),
    chargeMcpTool: async () => {
      chargeCalls += 1;
      throw new Error("should not charge");
    },
    completeMcpToolCharge: async () => undefined,
    refundFailedAgentTool: async () => undefined,
    toolDeps: {
      getMaaOperbox: async () => null,
      getSampleOperbox: async () => ({ operbox: sampleOperboxFixture, sourceName: "sample" }),
      listSavedPlans: async () => ({ plans: [] }),
      latestLocalGameReport: async () => null,
      getResources: async () => undefined,
      runPlan: async () => { throw new Error("should not solve"); },
      exportSchedule: async () => { throw new Error("should not export"); },
    },
  };

  await assert.rejects(
    () => invokeMcpTool({ request: postJson({ arguments: {} }), caller: makeCaller(), toolName: "not_a_tool", requestId: "r1", deps }),
    (error: unknown) => error instanceof PublicApiError && error.status === 404,
  );

  const disabledCaller = makeCaller();
  disabledCaller.policy.tools.query_skills.enabled = false;
  await assert.rejects(
    () => invokeMcpTool({ request: postJson({ arguments: { query: "银灰" } }), caller: disabledCaller, toolName: "query_skills", requestId: "r2", deps }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-AUTH-2007",
  );

  await assert.rejects(
    () => invokeMcpTool({ request: postJson({ arguments: { tags: [] } }), caller: makeCaller(), toolName: "calculate_recruitment", requestId: "r3", deps }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-REQ-1001" && Boolean(error.fieldErrors?.length),
  );

  await assert.rejects(
    () => invokeMcpTool({ request: postJson({ arguments: { boxSource: "maa" } }), caller: makeCaller(), toolName: "solve_schedule", requestId: "r4", deps }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-BOX-1101",
  );

  assert.equal(chargeCalls, 0);
});

test("invokeMcpTool skips billing for 0-point read-only tools and charges/completes 0.1-point analysis tools", async () => {
  resetMcpConcurrencyState();
  const events: string[] = [];
  const deps: Partial<McpInvokeRuntimeDeps> = {
    getWallet: async () => makeWallet(10),
    chargeMcpTool: async ({ toolName, points }) => {
      events.push(`charge:${toolName}:${points}`);
      return { charged: points, wallet: makeWallet(9.9), usageId: "usage-1" };
    },
    completeMcpToolCharge: async (usageId) => {
      events.push(`complete:${usageId}`);
    },
    refundFailedAgentTool: async (usageId) => {
      events.push(`refund:${usageId}`);
    },
    toolDeps: {
      getMaaOperbox: async () => null,
      getSampleOperbox: async () => ({ operbox: sampleOperboxFixture, sourceName: "sample" }),
      listSavedPlans: async () => ({ plans: [] }),
      latestLocalGameReport: async () => null,
      getResources: async () => undefined,
      runPlan: async () => { throw new Error("unused"); },
      exportSchedule: async () => { throw new Error("unused"); },
    },
  };

  const ro = await invokeMcpTool({
    request: postJson({ arguments: { query: "银灰" } }),
    caller: makeCaller(),
    toolName: "query_skills",
    requestId: "r-ro",
    deps,
  });
  assert.equal(ro.billing.chargedPoints, 0);
  assert.equal(ro.billing.usageId, null);
  assert.deepEqual(events, []);

  const calc = await invokeMcpTool({
    request: postJson({ arguments: { tags: ["资深干员"] } }),
    caller: makeCaller(),
    toolName: "calculate_recruitment",
    requestId: "r-calc",
    deps,
  });
  assert.equal(calc.billing.chargedPoints, 0.1);
  assert.equal(calc.billing.usageId, "usage-1");
  assert.equal(calc.billing.remainingPoints, 9.9);
  assert.deepEqual(events, ["charge:calculate_recruitment:0.1", "complete:usage-1"]);
});

test("invokeMcpTool auto-refunds on execution failure and maps 402 / 409 billing errors cleanly", async () => {
  resetMcpConcurrencyState();
  const events: string[] = [];

  await assert.rejects(
    () => invokeMcpTool({
      request: postJson({ arguments: { boxSource: "sample" } }),
      caller: makeCaller(),
      toolName: "solve_schedule",
      requestId: "r-insuff",
      deps: {
        getWallet: async () => makeWallet(0),
        chargeMcpTool: async () => { throw new BillingError("insufficient_points", "积分不足"); },
        completeMcpToolCharge: async () => undefined,
        refundFailedAgentTool: async () => undefined,
        toolDeps: {
          getMaaOperbox: async () => null,
          getSampleOperbox: async () => ({ operbox: sampleOperboxFixture, sourceName: "sample" }),
          listSavedPlans: async () => ({ plans: [] }),
          latestLocalGameReport: async () => null,
          getResources: async () => undefined,
          runPlan: async () => { throw new Error("should not execute"); },
          exportSchedule: async () => { throw new Error("should not export"); },
        },
      },
    }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-BILLING-4101" && error.status === 402,
  );

  await assert.rejects(
    () => invokeMcpTool({
      request: postJson({ arguments: { boxSource: "sample" } }, { "Idempotency-Key": "dup_key_1234567890" }),
      caller: makeCaller(),
      toolName: "solve_schedule",
      requestId: "r-dup",
      deps: {
        getWallet: async () => makeWallet(10),
        chargeMcpTool: async () => { throw new McpIdempotencyConflictError("completed", "duplicate"); },
        completeMcpToolCharge: async () => undefined,
        refundFailedAgentTool: async () => undefined,
        toolDeps: {
          getMaaOperbox: async () => null,
          getSampleOperbox: async () => ({ operbox: sampleOperboxFixture, sourceName: "sample" }),
          listSavedPlans: async () => ({ plans: [] }),
          latestLocalGameReport: async () => null,
          getResources: async () => undefined,
          runPlan: async () => { throw new Error("should not execute"); },
          exportSchedule: async () => { throw new Error("should not export"); },
        },
      },
    }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3005" && error.status === 409,
  );

  await assert.rejects(
    () => invokeMcpTool({
      request: postJson({ arguments: { boxSource: "sample" } }),
      caller: makeCaller(),
      toolName: "solve_schedule",
      requestId: "r-fail",
      deps: {
        getWallet: async () => makeWallet(10),
        chargeMcpTool: async () => {
          events.push("charged");
          return { charged: 1, wallet: makeWallet(9), usageId: "usage-fail" };
        },
        completeMcpToolCharge: async () => { events.push("completed"); },
        refundFailedAgentTool: async (id) => { events.push(`refunded:${id}`); },
        toolDeps: {
          getMaaOperbox: async () => null,
          getSampleOperbox: async () => ({ operbox: sampleOperboxFixture, sourceName: "sample" }),
          listSavedPlans: async () => ({ plans: [] }),
          latestLocalGameReport: async () => null,
          getResources: async () => undefined,
          runPlan: async () => { throw new Error("solver crashed"); },
          exportSchedule: async () => { throw new Error("should not export"); },
        },
      },
    }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3004",
  );
  assert.deepEqual(events, ["charged", "refunded:usage-fail"]);
});

test("invokeMcpTool enforces per-API concurrency limits independently across tools and releases slots", async () => {
  resetMcpConcurrencyState();
  let releaseSolve!: () => void;
  const solveGate = new Promise<void>((resolve) => { releaseSolve = resolve; });

  const makeSolveDeps = (wait: boolean): Partial<McpInvokeRuntimeDeps> => ({
    getWallet: async () => makeWallet(10),
    chargeMcpTool: async () => ({ charged: 1, wallet: makeWallet(9), usageId: "usage-slot" }),
    completeMcpToolCharge: async () => undefined,
    refundFailedAgentTool: async () => undefined,
    toolDeps: {
      getMaaOperbox: async () => null,
      getSampleOperbox: async () => ({ operbox: sampleOperboxFixture, sourceName: "sample" }),
      listSavedPlans: async () => ({ plans: [] }),
      latestLocalGameReport: async () => null,
      getResources: async () => undefined,
      runPlan: async () => {
        if (wait) await solveGate;
        throw new Error("simulated end");
      },
      exportSchedule: async () => { throw new Error("unused"); },
    },
  });

  const caller1 = makeCaller({ userId: "slot-user-1" });
  caller1.policy.tools.solve_schedule.maxConcurrentGlobal = 1;

  const firstPromise = invokeMcpTool({
    request: postJson({ arguments: { boxSource: "sample" } }),
    caller: caller1,
    toolName: "solve_schedule",
    requestId: "r-slot-1",
    deps: makeSolveDeps(true),
  }).catch(() => "finished");

  // Same user concurrent solve_schedule -> 409 AIC-PLAN-3005.
  await assert.rejects(
    () => invokeMcpTool({
      request: postJson({ arguments: { boxSource: "sample" } }),
      caller: caller1,
      toolName: "solve_schedule",
      requestId: "r-slot-2",
      deps: makeSolveDeps(false),
    }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3005",
  );

  // Different user blocked by solve_schedule global limit (1) -> 429 AIC-PLAN-3002.
  const caller2 = makeCaller({ userId: "slot-user-2" });
  caller2.policy.tools.solve_schedule.maxConcurrentGlobal = 1;
  await assert.rejects(
    () => invokeMcpTool({
      request: postJson({ arguments: { boxSource: "sample" } }),
      caller: caller2,
      toolName: "solve_schedule",
      requestId: "r-slot-3",
      deps: makeSolveDeps(false),
    }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3002",
  );

  // Same user calling a DIFFERENT tool (query_skills) is NOT blocked by solve_schedule's slot.
  const otherTool = await invokeMcpTool({
    request: postJson({ arguments: { query: "银灰" } }),
    caller: caller1,
    toolName: "query_skills",
    requestId: "r-other-tool",
    deps: { getWallet: async () => makeWallet(10) },
  });
  assert.equal(otherTool.tool, "query_skills");

  releaseSolve();
  assert.equal(await firstPromise, "finished");

  // Per-tool concurrency on non-solve tool (calculate_recruitment) blocks per-user and global independently.
  let releaseRecruit!: () => void;
  const recruitGate = new Promise<void>((resolve) => { releaseRecruit = resolve; });
  const recruitCallerA = makeCaller({ userId: "recruit-a" });
  recruitCallerA.policy.tools.calculate_recruitment.maxConcurrentPerUser = 1;
  recruitCallerA.policy.tools.calculate_recruitment.maxConcurrentGlobal = 1;
  const recruitCallerB = makeCaller({ userId: "recruit-b" });
  recruitCallerB.policy.tools.calculate_recruitment.maxConcurrentPerUser = 1;
  recruitCallerB.policy.tools.calculate_recruitment.maxConcurrentGlobal = 1;

  const recruitDeps = (wait: boolean): Partial<McpInvokeRuntimeDeps> => ({
    getWallet: async () => makeWallet(10),
    chargeMcpTool: async () => {
      if (wait) await recruitGate;
      return { charged: 0.1, wallet: makeWallet(9.9), usageId: "u-rec" };
    },
    completeMcpToolCharge: async () => undefined,
    refundFailedAgentTool: async () => undefined,
    toolDeps: {
      getMaaOperbox: async () => null,
      getSampleOperbox: async () => ({ operbox: sampleOperboxFixture, sourceName: "sample" }),
      listSavedPlans: async () => ({ plans: [] }),
      latestLocalGameReport: async () => null,
      getResources: async () => undefined,
      runPlan: async () => { throw new Error("unused"); },
      exportSchedule: async () => { throw new Error("unused"); },
    },
  });

  const recruitInFlight = invokeMcpTool({
    request: postJson({ arguments: { tags: ["资深干员"] } }),
    caller: recruitCallerA,
    toolName: "calculate_recruitment",
    requestId: "r-rec-1",
    deps: recruitDeps(true),
  });

  await assert.rejects(
    () => invokeMcpTool({
      request: postJson({ arguments: { tags: ["资深干员"] } }),
      caller: recruitCallerA,
      toolName: "calculate_recruitment",
      requestId: "r-rec-2",
      deps: recruitDeps(false),
    }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001" && error.status === 429,
  );

  await assert.rejects(
    () => invokeMcpTool({
      request: postJson({ arguments: { tags: ["资深干员"] } }),
      caller: recruitCallerB,
      toolName: "calculate_recruitment",
      requestId: "r-rec-3",
      deps: recruitDeps(false),
    }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001" && error.status === 429,
  );

  releaseRecruit();
  const finishedRecruit = await recruitInFlight;
  assert.equal(finishedRecruit.tool, "calculate_recruitment");

  // Slot released -> caller B can now invoke calculate_recruitment cleanly.
  const afterRelease = await invokeMcpTool({
    request: postJson({ arguments: { tags: ["资深干员"] } }),
    caller: recruitCallerB,
    toolName: "calculate_recruitment",
    requestId: "r-rec-4",
    deps: recruitDeps(false),
  });
  assert.equal(afterRelease.tool, "calculate_recruitment");
});

test("invokeMcpTool isolates rate-limit buckets per tool and enforces zero-balance free cap", async () => {
  resetMcpConcurrencyState();
  resetMcpRateLimitState();
  const prevRateFlag = process.env.BETA_RATE_LIMIT_ENABLED;
  process.env.BETA_RATE_LIMIT_ENABLED = "1";
  try {
    const freeCaller = makeCaller({ userId: "tier-free-user" });
    freeCaller.policy.globalGuards.zeroBalanceFreePerMin = 2;
    freeCaller.policy.globalGuards.zeroBalanceFreePerHour = 10;

    const paidCaller = makeCaller({ userId: "tier-paid-user" });
    paidCaller.policy.tools.query_skills.rateLimitCount = 2;
    paidCaller.policy.tools.query_skills.rateLimitWindowSeconds = 60;
    paidCaller.policy.tools.resolve_operator.rateLimitCount = 3;
    paidCaller.policy.tools.resolve_operator.rateLimitWindowSeconds = 60;

    const freeDeps: Partial<McpInvokeRuntimeDeps> = { getWallet: async () => makeWallet(0) };
    const paidDeps: Partial<McpInvokeRuntimeDeps> = {
      getWallet: async () => makeWallet(5),
      toolDeps: {
        getMaaOperbox: async () => null,
        getSampleOperbox: async () => ({ operbox: sampleOperboxFixture, sourceName: "sample" }),
        listSavedPlans: async () => ({ plans: [] }),
        latestLocalGameReport: async () => null,
        getResources: async () => undefined,
        runPlan: async () => { throw new Error("unused"); },
        exportSchedule: async () => { throw new Error("unused"); },
      },
    };

    for (let i = 0; i < 2; i += 1) {
      await invokeMcpTool({ request: postJson({ arguments: { query: "银灰" } }), caller: freeCaller, toolName: "query_skills", requestId: `f-${i}`, deps: freeDeps });
    }
    await assert.rejects(
      () => invokeMcpTool({ request: postJson({ arguments: { query: "银灰" } }), caller: freeCaller, toolName: "query_skills", requestId: "f-over", deps: freeDeps }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001" && error.status === 429,
    );

    // Exhaust query_skills (limit 2) on paidCaller...
    for (let i = 0; i < 2; i += 1) {
      await invokeMcpTool({ request: postJson({ arguments: { query: "银灰" } }), caller: paidCaller, toolName: "query_skills", requestId: `p-qs-${i}`, deps: paidDeps });
    }
    await assert.rejects(
      () => invokeMcpTool({ request: postJson({ arguments: { query: "银灰" } }), caller: paidCaller, toolName: "query_skills", requestId: "p-qs-over", deps: paidDeps }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001" && error.status === 429,
    );

    // ...yet resolve_operator still has its own independent bucket (limit 3)!
    for (let i = 0; i < 3; i += 1) {
      await invokeMcpTool({ request: postJson({ arguments: { query: "银灰" } }), caller: paidCaller, toolName: "resolve_operator", requestId: `p-ro-${i}`, deps: paidDeps });
    }
    await assert.rejects(
      () => invokeMcpTool({ request: postJson({ arguments: { query: "银灰" } }), caller: paidCaller, toolName: "resolve_operator", requestId: "p-ro-over", deps: paidDeps }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001" && error.status === 429,
    );
  } finally {
    if (prevRateFlag === undefined) delete process.env.BETA_RATE_LIMIT_ENABLED;
    else process.env.BETA_RATE_LIMIT_ENABLED = prevRateFlag;
  }
});

test("withMcpEndpointGuard enforces per-endpoint enablement, concurrency, and rate limits independently", async () => {
  resetMcpConcurrencyState();
  resetMcpRateLimitState();
  const prevRateFlag = process.env.BETA_RATE_LIMIT_ENABLED;
  process.env.BETA_RATE_LIMIT_ENABLED = "1";
  try {
    const caller = makeCaller({ userId: "endpoint-guard-user" });
    caller.policy.endpoints.account.enabled = false;
    caller.policy.endpoints.tools.maxConcurrentPerUser = 1;
    caller.policy.endpoints.tools.rateLimitCount = 2;
    caller.policy.endpoints.tools.rateLimitWindowSeconds = 60;

    const req = () => new Request("https://riic.test/api/v1/tools", { method: "GET" });

    await assert.rejects(
      () => withMcpEndpointGuard("account", req(), caller, async () => "nope"),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-AUTH-2007",
    );

    let releaseTools!: () => void;
    const toolsGate = new Promise<void>((resolve) => { releaseTools = resolve; });
    const inFlight = withMcpEndpointGuard("tools", req(), caller, async () => {
      await toolsGate;
      return "ok-1";
    });

    await assert.rejects(
      () => withMcpEndpointGuard("tools", req(), caller, async () => "blocked-conc"),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001" && error.status === 429,
    );

    releaseTools();
    assert.equal(await inFlight, "ok-1");

    // 2 calls already hit rate-limit bucket (in-flight + blocked-conc both passed rate limit before concurrency check),
    // so next call should now be rate-limited.
    await assert.rejects(
      () => withMcpEndpointGuard("tools", req(), caller, async () => "blocked-rate"),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001" && error.status === 429,
    );
  } finally {
    if (prevRateFlag === undefined) delete process.env.BETA_RATE_LIMIT_ENABLED;
    else process.env.BETA_RATE_LIMIT_ENABLED = prevRateFlag;
  }
});

test("buildMcpAccountLimitsView exposes per-API user limits without leaking internal global capacities", () => {
  const policy = defaultMcpApiPolicy({});
  const paidView = buildMcpAccountLimitsView(policy, true);
  assert.equal(paidView.rateLimitTier, "paid");
  assert.equal("zeroBalanceFreeCap" in paidView, false);
  assert.equal("maxConcurrentGlobal" in paidView.tools.solve_schedule, false);
  assert.equal("maxConcurrentGlobal" in paidView.endpoints.account, false);
  assert.equal(paidView.tools.solve_schedule.maxConcurrentPerUser, 1);
  assert.equal(paidView.tools.solve_schedule.rateLimitWindowSeconds, 600);

  const freeView = buildMcpAccountLimitsView(policy, false);
  assert.equal(freeView.rateLimitTier, "free_trial");
  assert.deepEqual(freeView.zeroBalanceFreeCap, { perMin: 20, perHour: 60 });
});

test("invokeMcpTool and withMcpEndpointGuard record live concurrency snapshots, peak metrics, and rejections", async () => {
  resetMcpConcurrencyState();
  resetMcpApiMetricsState();

  let releaseTools!: () => void;
  const toolsGate = new Promise<void>((resolve) => { releaseTools = resolve; });
  const caller = makeCaller({ userId: "metrics-obs-user" });
  caller.policy.endpoints.tools.maxConcurrentPerUser = 1;
  caller.policy.endpoints.tools.maxConcurrentGlobal = 1;

  const req = () => new Request("https://riic.test/api/v1/tools", { method: "GET" });
  const inFlight = withMcpEndpointGuard("tools", req(), caller, async () => {
    const snapshot = getLiveMcpConcurrencySnapshot();
    assert.deepEqual(snapshot, [{ apiName: "endpoint:tools", activeGlobal: 1, activeUsers: 1 }]);
    await toolsGate;
    return "ok";
  });

  await assert.rejects(
    () => withMcpEndpointGuard("tools", req(), caller, async () => "blocked"),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001",
  );

  releaseTools();
  assert.equal(await inFlight, "ok");
  assert.deepEqual(getLiveMcpConcurrencySnapshot(), []);

  const pending = getPendingMcpApiMetrics();
  const toolsMetric = pending.find((row) => row.apiName === "endpoint:tools");
  assert.ok(toolsMetric);
  assert.equal(toolsMetric.peakConcurrent, 1);
  assert.equal(toolsMetric.requestCount, 1);
  assert.equal(toolsMetric.rejectedCount, 1);
});

test("resolveMcpClientIp trusts forwarded client IP only with valid shared gateway secret and valid IP syntax", () => {
  const secret = "super-secret-mcp-gateway-token-1234";
  const reqWithHeaders = (headers: Record<string, string>) =>
    new Request("https://riic.test/api/v1/tools", { method: "GET", headers });

  // No configured secret -> ignores spoofed forwarded header.
  assert.equal(
    resolveMcpClientIp(reqWithHeaders({
      [MCP_GATEWAY_SECRET_HEADER]: secret,
      [MCP_GATEWAY_CLIENT_IP_HEADER]: "203.0.113.42",
    }), {}),
    "direct",
  );

  // Configured secret too short (<16 chars) -> rejected safely.
  assert.equal(
    resolveMcpClientIp(reqWithHeaders({
      [MCP_GATEWAY_SECRET_HEADER]: "short-secret",
      [MCP_GATEWAY_CLIENT_IP_HEADER]: "203.0.113.42",
    }), { API_GATEWAY_SHARED_SECRET: "short-secret" }),
    "direct",
  );

  // Mismatched secret -> ignores header.
  assert.equal(
    resolveMcpClientIp(reqWithHeaders({
      [MCP_GATEWAY_SECRET_HEADER]: "wrong-secret-value-1234567890",
      [MCP_GATEWAY_CLIENT_IP_HEADER]: "203.0.113.42",
    }), { API_GATEWAY_SHARED_SECRET: secret }),
    "direct",
  );

  // Valid secret + invalid IP syntax -> ignores header.
  assert.equal(
    resolveMcpClientIp(reqWithHeaders({
      [MCP_GATEWAY_SECRET_HEADER]: secret,
      [MCP_GATEWAY_CLIENT_IP_HEADER]: "203.0.113.42, 198.51.100.1",
    }), { API_GATEWAY_SHARED_SECRET: secret }),
    "direct",
  );

  // Valid secret + valid IPv4 & IPv6 -> returns forwarded client IP.
  assert.equal(
    resolveMcpClientIp(reqWithHeaders({
      [MCP_GATEWAY_SECRET_HEADER]: secret,
      [MCP_GATEWAY_CLIENT_IP_HEADER]: "203.0.113.42",
    }), { API_GATEWAY_SHARED_SECRET: secret }),
    "203.0.113.42",
  );
  assert.equal(
    resolveMcpClientIp(reqWithHeaders({
      [MCP_GATEWAY_SECRET_HEADER]: secret,
      [MCP_GATEWAY_CLIENT_IP_HEADER]: "2001:db8::1",
    }), { API_GATEWAY_SHARED_SECRET: secret }),
    "2001:db8::1",
  );

  // Trusted reverse proxy mode: default x-forwarded-for ignores spoofed CF-Connecting-IP / X-Real-IP (N3).
  assert.equal(
    resolveMcpClientIp(reqWithHeaders({
      "cf-connecting-ip": "198.51.100.99",
      "x-real-ip": "198.51.100.88",
      "x-forwarded-for": "1.2.3.4, 198.51.100.44",
    }), { BETA_TRUST_PROXY_HEADERS: "1" }),
    "198.51.100.44",
  );
  assert.equal(
    resolveMcpClientIp(reqWithHeaders({
      "x-forwarded-for": "1.2.3.4, 198.51.100.44, 10.0.0.1",
    }), { BETA_TRUST_PROXY_HEADERS: "1", BETA_TRUST_PROXY_HOPS: "2" }),
    "198.51.100.44",
  );
  // Explicit MCP_TRUST_PROXY_HEADER=cf-connecting-ip / x-real-ip honors ONLY that configured header.
  assert.equal(
    resolveMcpClientIp(reqWithHeaders({
      "cf-connecting-ip": "198.51.100.7",
      "x-real-ip": "198.51.100.8",
      "x-forwarded-for": "1.2.3.4, 198.51.100.9",
    }), { BETA_TRUST_PROXY_HEADERS: "1", MCP_TRUST_PROXY_HEADER: "cf-connecting-ip" }),
    "198.51.100.7",
  );
  assert.equal(
    resolveMcpClientIp(reqWithHeaders({
      "cf-connecting-ip": "198.51.100.99",
      "x-real-ip": "198.51.100.8",
      "x-forwarded-for": "1.2.3.4, 198.51.100.9",
    }), { BETA_TRUST_PROXY_HEADERS: "1", MCP_TRUST_PROXY_HEADER: "x-real-ip" }),
    "198.51.100.8",
  );
  assert.equal(resolveVerifiedMcpClientIp(reqWithHeaders({}), {}), null);
  assert.equal(
    resolveVerifiedMcpClientIp(reqWithHeaders({
      [MCP_GATEWAY_SECRET_HEADER]: secret,
      [MCP_GATEWAY_CLIENT_IP_HEADER]: "203.0.113.42",
    }), { API_GATEWAY_SHARED_SECRET: secret }),
    "203.0.113.42",
  );
});

test("H1 regression: sharded MCP rate limiter isolates mcp:ip floods from user quotas and platform buckets", async () => {
  resetMcpConcurrencyState();
  resetMcpRateLimitState();
  const prevRateFlag = process.env.BETA_RATE_LIMIT_ENABLED;
  process.env.BETA_RATE_LIMIT_ENABLED = "1";
  try {
    // Seed both a platform-server bucket (unrelated module) and an MCP zero-balance user bucket.
    const platformSubject = `site-victim-${Date.now()}`;
    enforceRateLimit("site-login-test", platformSubject, 1, 60_000, "AIC-RATE-6001");

    const freeCaller = makeCaller({ userId: "h1-free-user" });
    freeCaller.policy.globalGuards.zeroBalanceFreePerMin = 1;
    freeCaller.policy.globalGuards.zeroBalanceFreePerHour = 10;
    const freeDeps: Partial<McpInvokeRuntimeDeps> = { getWallet: async () => makeWallet(0) };

    await invokeMcpTool({
      request: postJson({ arguments: { query: "银灰" } }),
      caller: freeCaller,
      toolName: "query_skills",
      requestId: "h1-free-1",
      deps: freeDeps,
    });
    await assert.rejects(
      () => invokeMcpTool({
        request: postJson({ arguments: { query: "银灰" } }),
        caller: freeCaller,
        toolName: "query_skills",
        requestId: "h1-free-2",
        deps: freeDeps,
      }),
      (error: unknown) => error instanceof PublicApiError && error.status === 429,
    );

    // Flood mcp:ip with 1,500 distinct spoofed IPs (3x bucket cap of 500).
    for (let i = 0; i < 1_500; i += 1) {
      enforceMcpRateLimit("mcp:ip", `198.51.${Math.floor(i / 256)}.${i % 256}`, 10, 60_000, "AIC-RATE-6001", { maxKeys: 500 });
    }
    assert.equal(getMcpRateLimitBucketSize("mcp:ip") <= 500, true);

    // Neither the MCP zero-balance user quota NOR the platform-server bucket was evicted!
    await assert.rejects(
      () => invokeMcpTool({
        request: postJson({ arguments: { query: "银灰" } }),
        caller: freeCaller,
        toolName: "query_skills",
        requestId: "h1-free-after-flood",
        deps: freeDeps,
      }),
      (error: unknown) => error instanceof PublicApiError && error.status === 429,
    );
    assert.throws(
      () => enforceRateLimit("site-login-test", platformSubject, 1, 60_000, "AIC-RATE-6001"),
      (error: unknown) => error instanceof PublicApiError && error.status === 429,
    );
  } finally {
    if (prevRateFlag === undefined) delete process.env.BETA_RATE_LIMIT_ENABLED;
    else process.env.BETA_RATE_LIMIT_ENABLED = prevRateFlag;
  }
});

test("H4 regression: direct callers without proxy headers never share a global direct IP bucket, while verified IPs still enforce fallback", async () => {
  resetMcpConcurrencyState();
  resetMcpRateLimitState();
  const prevRateFlag = process.env.BETA_RATE_LIMIT_ENABLED;
  const prevTrustProxy = process.env.BETA_TRUST_PROXY_HEADERS;
  const prevSecret = process.env.API_GATEWAY_SHARED_SECRET;
  process.env.BETA_RATE_LIMIT_ENABLED = "1";
  delete process.env.BETA_TRUST_PROXY_HEADERS;
  process.env.API_GATEWAY_SHARED_SECRET = "gateway-secret-for-h4-regression-test";

  try {
    const callerA = makeCaller({ userId: "h4-direct-a" });
    callerA.policy.globalGuards.ipFallbackEnabled = true;
    callerA.policy.globalGuards.ipFallbackPerMin = 2;
    const callerB = makeCaller({ userId: "h4-direct-b" });
    callerB.policy.globalGuards.ipFallbackEnabled = true;
    callerB.policy.globalGuards.ipFallbackPerMin = 2;
    const paidDeps: Partial<McpInvokeRuntimeDeps> = { getWallet: async () => makeWallet(10) };

    // Direct calls without proxy/gateway headers: callerA runs 4 times, callerB is completely unaffected.
    for (let i = 0; i < 4; i += 1) {
      await invokeMcpTool({
        request: postJson({ arguments: { query: "银灰" } }),
        caller: callerA,
        toolName: "query_skills",
        requestId: `h4-a-${i}`,
        deps: paidDeps,
      });
    }
    const resB = await invokeMcpTool({
      request: postJson({ arguments: { query: "银灰" } }),
      caller: callerB,
      toolName: "query_skills",
      requestId: "h4-b-0",
      deps: paidDeps,
    });
    assert.equal(resB.tool, "query_skills");

    // Verified client IP via trusted gateway DOES enforce ipFallbackPerMin = 2.
    const verifiedHeaders = {
      [MCP_GATEWAY_SECRET_HEADER]: process.env.API_GATEWAY_SHARED_SECRET,
      [MCP_GATEWAY_CLIENT_IP_HEADER]: "203.0.113.88",
    };
    await invokeMcpTool({
      request: postJson({ arguments: { query: "银灰" } }, verifiedHeaders),
      caller: callerA,
      toolName: "query_skills",
      requestId: "h4-vip-1",
      deps: paidDeps,
    });
    await invokeMcpTool({
      request: postJson({ arguments: { query: "银灰" } }, verifiedHeaders),
      caller: callerA,
      toolName: "query_skills",
      requestId: "h4-vip-2",
      deps: paidDeps,
    });
    await assert.rejects(
      () => invokeMcpTool({
        request: postJson({ arguments: { query: "银灰" } }, verifiedHeaders),
        caller: callerA,
        toolName: "query_skills",
        requestId: "h4-vip-3",
        deps: paidDeps,
      }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001" && error.status === 429,
    );
  } finally {
    if (prevRateFlag === undefined) delete process.env.BETA_RATE_LIMIT_ENABLED;
    else process.env.BETA_RATE_LIMIT_ENABLED = prevRateFlag;
    if (prevTrustProxy === undefined) delete process.env.BETA_TRUST_PROXY_HEADERS;
    else process.env.BETA_TRUST_PROXY_HEADERS = prevTrustProxy;
    if (prevSecret === undefined) delete process.env.API_GATEWAY_SHARED_SECRET;
    else process.env.API_GATEWAY_SHARED_SECRET = prevSecret;
  }
});

test("H3 regression: mcpFailureResponse preserves JSON envelope and samples high-frequency 4xx rejections", async () => {
  resetMcpFailureLogState();
  const logged: string[] = [];
  const sink = (line: string) => { logged.push(line); };

  // Burst 200 kill-switch 404 rejections -> only first 10 logged within the sampling window.
  let lastRes!: Response;
  for (let i = 0; i < 200; i += 1) {
    lastRes = mcpFailureResponse(
      new PublicApiError("AIC-AUTH-2007", { message: "当前站点暂未开放 API 服务。" }),
      `req-404-${i}`,
      "/api/v1/tools/[name]/invoke",
      performance.now(),
      "AIC-SYS-5000",
      undefined,
      { logSink: sink },
    );
  }
  assert.equal(logged.length, 10);
  assert.equal(lastRes.status, 404);
  assert.equal(lastRes.headers.get("cache-control"), "private, no-store");
  assert.equal(lastRes.headers.get("x-request-id"), "req-404-199");
  const body404 = await lastRes.json() as { success: boolean; error: { code: string; requestId: string } };
  assert.equal(body404.success, false);
  assert.equal(body404.error.code, "AIC-AUTH-2007");
  assert.equal(body404.error.requestId, "req-404-199");

  // 429 carries Retry-After header and retryAfterSeconds in body.
  const res429 = mcpFailureResponse(
    new PublicApiError("AIC-RATE-6001", { retryAfter: 12 }),
    "req-429",
    "/api/v1/account",
    performance.now(),
    "AIC-SYS-5000",
    undefined,
    { logSink: sink },
  );
  assert.equal(res429.status, 429);
  assert.equal(res429.headers.get("retry-after"), "12");
  const body429 = await res429.json() as { error: { retryAfterSeconds?: number; retryable: boolean } };
  assert.equal(body429.error.retryAfterSeconds, 12);
  assert.equal(body429.error.retryable, true);
});

test("N4 regression: queued MCP DB concurrency gate lets 70 concurrent legitimate calls succeed while capping DB ops to <= 4 and prioritizing settlement", async () => {
  resetMcpConcurrencyState();
  resetMcpRateLimitState();
  resetMcpDbGateState();

  // 1. 10 accounts x 7 concurrent = 70 concurrent /api/v1/account calls (below Admin limit 200):
  //    ALL 70/70 must succeed (no hidden 48 cap!) while concurrent DB operations never exceed 4.
  let activeDb = 0;
  let peakDb = 0;
  const req = () => new Request("https://riic.test/api/v1/account", { method: "GET" });
  const burstTasks = Array.from({ length: 70 }, (_, idx) => {
    const caller = makeCaller({ userId: `n4-user-${idx % 10}` });
    return withMcpEndpointGuard("account", req(), caller, async () =>
      withMcpDbBudget(async () => {
        activeDb += 1;
        peakDb = Math.max(peakDb, activeDb);
        await new Promise((r) => setTimeout(r, 2));
        activeDb -= 1;
        return `ok-${idx}`;
      }, { maxConcurrent: 4, maxQueue: 96, queueTimeoutMs: 2_000 }),
    );
  });
  const burstResults = await Promise.all(burstTasks);
  assert.equal(burstResults.length, 70);
  assert.equal(peakDb <= 4, true);
  assert.equal(getLiveMcpTotalInFlight(), 0);
  assert.deepEqual(getMcpDbGateSnapshot(), { active: 0, queued: 0 });

  // 2. When queue saturates (maxConcurrent=2, maxQueue=2), excess normal requests shed with 429,
  //    while priority settlement writes are NEVER shed and execute ahead of normal waiters.
  let releaseFirst!: () => void;
  const holdGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const executionOrder: string[] = [];

  const active1 = withMcpDbBudget(async () => { await holdGate; executionOrder.push("active1"); }, { maxConcurrent: 2, maxQueue: 2 });
  const active2 = withMcpDbBudget(async () => { await holdGate; executionOrder.push("active2"); }, { maxConcurrent: 2, maxQueue: 2 });
  const queued1 = withMcpDbBudget(async () => { executionOrder.push("queued1"); }, { maxConcurrent: 2, maxQueue: 2 });
  const queued2 = withMcpDbBudget(async () => { executionOrder.push("queued2"); }, { maxConcurrent: 2, maxQueue: 2 });

  // 5th normal op exceeds maxQueue=2 -> immediate 429 shed.
  await assert.rejects(
    () => withMcpDbBudget(async () => "shed", { maxConcurrent: 2, maxQueue: 2 }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001" && error.status === 429,
  );

  // Priority settlement write is accepted even though normal queue is full, and runs ahead of queued1/queued2!
  const priorityWrite = withMcpDbPriorityBudget(async () => { executionOrder.push("priority-settlement"); }, { maxConcurrent: 2 });

  releaseFirst();
  await Promise.all([active1, active2, queued1, queued2, priorityWrite]);
  assert.equal(executionOrder.indexOf("priority-settlement") < executionOrder.indexOf("queued1"), true);
  assert.deepEqual(getMcpDbGateSnapshot(), { active: 0, queued: 0 });
});

test("L2 regression: transient or persistent completeMcpToolCharge failure after tool success never triggers false refund", async () => {
  resetMcpConcurrencyState();
  resetMcpRateLimitState();

  let completeAttempts = 0;
  let refundCalls = 0;
  const retryResult = await invokeMcpTool({
    request: postJson({ arguments: { tags: ["资深干员"] } }),
    caller: makeCaller({ userId: "l2-retry-user" }),
    toolName: "calculate_recruitment",
    requestId: "l2-retry-1",
    deps: {
      getWallet: async () => makeWallet(10),
      chargeMcpTool: async () => ({ charged: 0.1, wallet: makeWallet(9.9), usageId: "usage-l2-1" }),
      completeMcpToolCharge: async () => {
        completeAttempts += 1;
        if (completeAttempts === 1) throw new Error("transient db timeout");
      },
      refundFailedAgentTool: async () => { refundCalls += 1; },
    },
  });
  assert.equal(retryResult.billing.chargedPoints, 0.1);
  assert.equal(completeAttempts, 2);
  assert.equal(refundCalls, 0);

  // Even when both settlement attempts fail, delivered result is returned without falsely refunding.
  let persistentAttempts = 0;
  let persistentRefunds = 0;
  const deliveredResult = await invokeMcpTool({
    request: postJson({ arguments: { tags: ["资深干员"] } }),
    caller: makeCaller({ userId: "l2-persist-user" }),
    toolName: "calculate_recruitment",
    requestId: "l2-persist-1",
    deps: {
      getWallet: async () => makeWallet(10),
      chargeMcpTool: async () => ({ charged: 0.1, wallet: makeWallet(9.9), usageId: "usage-l2-2" }),
      completeMcpToolCharge: async () => {
        persistentAttempts += 1;
        throw new Error("db still timing out");
      },
      refundFailedAgentTool: async () => { persistentRefunds += 1; },
    },
  });
  assert.equal(deliveredResult.billing.usageId, "usage-l2-2");
  assert.equal(persistentAttempts, 2);
  assert.equal(persistentRefunds, 0);
});

test("R3-3 regression: db-gate 429 rejections increment rejectedCount instead of errorCount on endpoints and tools", async () => {
  resetMcpConcurrencyState();
  resetMcpRateLimitState();
  resetMcpDbGateState();
  resetMcpApiMetricsState();

  const prevMax = process.env.MCP_MAX_DB_CONCURRENT;
  const prevQueue = process.env.MCP_MAX_DB_QUEUE;
  process.env.MCP_MAX_DB_CONCURRENT = "1";
  process.env.MCP_MAX_DB_QUEUE = "1";

  try {
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => { releaseHold = resolve; });

    // Saturate db-gate (1 active + 1 queued) so subsequent calls fail fast with 429.
    const holder1 = withMcpDbBudget(async () => { await hold; });
    const holder2 = withMcpDbBudget(async () => undefined);

    const caller = makeCaller({ userId: "r3-metrics-user" });
    const reqAccount = new Request("https://riic.test/api/v1/account", { method: "GET" });

    // 1. Endpoint callback throwing db-gate 429 must be recorded as rejectedCount (NOT errorCount).
    await assert.rejects(
      () => withMcpEndpointGuard("account", reqAccount, caller, () => withMcpDbBudget(async () => "blocked")),
      (error: unknown) => error instanceof PublicApiError && error.status === 429,
    );

    // 2. Free tool wallet pre-check throwing db-gate 429 must be recorded as rejectedCount (NOT errorCount).
    await assert.rejects(
      () => invokeMcpTool({
        request: postJson({ arguments: { query: "银灰" } }),
        caller,
        toolName: "query_skills",
        requestId: "r3-3-tool-429",
        deps: { getWallet: async () => makeWallet(10) },
      }),
      (error: unknown) => error instanceof PublicApiError && error.status === 429,
    );

    releaseHold();
    await Promise.all([holder1, holder2]);

    const pending = getPendingMcpApiMetrics();
    const accountMetric = pending.find((row) => row.apiName === "endpoint:account");
    const toolMetric = pending.find((row) => row.apiName === "query_skills");

    assert.ok(accountMetric);
    assert.equal(accountMetric.rejectedCount, 1);
    assert.equal(accountMetric.errorCount, 0);

    assert.ok(toolMetric);
    assert.equal(toolMetric.rejectedCount, 1);
    assert.equal(toolMetric.errorCount, 0);
  } finally {
    if (prevMax === undefined) delete process.env.MCP_MAX_DB_CONCURRENT;
    else process.env.MCP_MAX_DB_CONCURRENT = prevMax;
    if (prevQueue === undefined) delete process.env.MCP_MAX_DB_QUEUE;
    else process.env.MCP_MAX_DB_QUEUE = prevQueue;
  }
});
