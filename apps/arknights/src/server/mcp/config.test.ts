import assert from "node:assert/strict";
import test from "node:test";
import {
  getMcpApiPolicy,
  resetMcpPolicyCacheState,
} from "./config.ts";
import {
  applyMcpPolicyBatchPatch,
  canAccessMcpApi,
  defaultMcpApiPolicy,
  MCP_ENDPOINT_CATALOG,
  MCP_ENDPOINT_NAMES,
  MCP_TOOL_CATALOG,
  MCP_TOOL_NAMES,
  McpPolicyValidationError,
  normalizeStoredMcpPolicy,
  validateMcpApiPolicy,
} from "../../mcp-policy.ts";

test("default MCP policy starts disabled with schemaVersion 2 per-API pricing, concurrency, and rate limits", () => {
  const policy = defaultMcpApiPolicy({});
  assert.equal(policy.schemaVersion, 2);
  assert.equal(policy.accessMode, "disabled");
  assert.equal(MCP_ENDPOINT_NAMES.length, 2);
  assert.equal(MCP_ENDPOINT_CATALOG.length, 2);
  assert.equal(MCP_TOOL_NAMES.length, 11);
  assert.equal(MCP_TOOL_CATALOG.length, 11);

  for (const endpoint of MCP_ENDPOINT_NAMES) {
    assert.deepEqual(policy.endpoints[endpoint], {
      enabled: true,
      maxConcurrentPerUser: 10,
      maxConcurrentGlobal: 200,
      rateLimitCount: 120,
      rateLimitWindowSeconds: 60,
    });
  }

  for (const name of [
    "resolve_operator",
    "query_skills",
    "kb_route",
    "kb_read",
    "load_agent_skill",
    "preview_solve_defaults",
    "diagnose_account",
  ] as const) {
    assert.deepEqual(policy.tools[name], {
      enabled: true,
      points: 0,
      maxConcurrentPerUser: 10,
      maxConcurrentGlobal: 100,
      rateLimitCount: 120,
      rateLimitWindowSeconds: 60,
    });
  }
  for (const name of [
    "calculate_recruitment",
    "calculate_mastery",
    "analyze_daily_production",
  ] as const) {
    assert.deepEqual(policy.tools[name], {
      enabled: true,
      points: 0.1,
      maxConcurrentPerUser: 5,
      maxConcurrentGlobal: 50,
      rateLimitCount: 60,
      rateLimitWindowSeconds: 60,
    });
  }
  assert.deepEqual(policy.tools.solve_schedule, {
    enabled: true,
    points: 1,
    maxConcurrentPerUser: 1,
    maxConcurrentGlobal: 2,
    rateLimitCount: 10,
    rateLimitWindowSeconds: 600,
  });

  assert.deepEqual(policy.globalGuards, {
    zeroBalanceFreePerMin: 20,
    zeroBalanceFreePerHour: 60,
    ipFallbackEnabled: true,
    ipFallbackPerMin: 300,
  });
});

test("env overrides apply valid pricing and ignore invalid overrides safely", () => {
  const policy = defaultMcpApiPolicy({
    MCP_API_ACCESS_MODE: "admin",
    MCP_TOOL_PRICING_JSON: JSON.stringify({
      solve_schedule: 2,
      calculate_mastery: 0.05,
      query_skills: -1,
      kb_read: 0.12345,
      unknown_tool: 9,
    }),
  });
  assert.equal(policy.accessMode, "admin");
  assert.equal(policy.tools.solve_schedule.points, 2);
  assert.equal(policy.tools.calculate_mastery.points, 0.05);
  assert.equal(policy.tools.query_skills.points, 0);
  assert.equal(policy.tools.kb_read.points, 0);

  const fallback = defaultMcpApiPolicy({ MCP_TOOL_PRICING_JSON: "{not-json" });
  assert.equal(fallback.tools.solve_schedule.points, 1);
});

test("validateMcpApiPolicy enforces pricing precision and per-API concurrency & rate-limit invariants", () => {
  const valid = defaultMcpApiPolicy({});
  assert.deepEqual(validateMcpApiPolicy(valid), valid);

  assert.throws(
    () => validateMcpApiPolicy({ ...valid, accessMode: "everyone" }),
    McpPolicyValidationError,
  );
  assert.throws(
    () => validateMcpApiPolicy({
      ...valid,
      tools: { ...valid.tools, solve_schedule: { ...valid.tools.solve_schedule, points: 0.00001 } },
    }),
    McpPolicyValidationError,
  );
  assert.throws(
    () => validateMcpApiPolicy({
      ...valid,
      tools: {
        ...valid.tools,
        solve_schedule: { ...valid.tools.solve_schedule, maxConcurrentPerUser: 3, maxConcurrentGlobal: 2 },
      },
    }),
    McpPolicyValidationError,
  );
  assert.throws(
    () => validateMcpApiPolicy({
      ...valid,
      tools: {
        ...valid.tools,
        solve_schedule: { ...valid.tools.solve_schedule, maxConcurrentGlobal: 5 },
      },
    }),
    McpPolicyValidationError,
  );
  assert.throws(
    () => validateMcpApiPolicy({
      ...valid,
      tools: {
        ...valid.tools,
        query_skills: { ...valid.tools.query_skills, rateLimitWindowSeconds: 0 },
      },
    }),
    McpPolicyValidationError,
  );
  assert.throws(
    () => validateMcpApiPolicy({
      ...valid,
      endpoints: {
        ...valid.endpoints,
        tools: { ...valid.endpoints.tools, maxConcurrentPerUser: 20, maxConcurrentGlobal: 10 },
      },
    }),
    McpPolicyValidationError,
  );
  assert.throws(
    () => validateMcpApiPolicy({
      ...valid,
      globalGuards: { ...valid.globalGuards, zeroBalanceFreePerMin: 80, zeroBalanceFreePerHour: 60 },
    }),
    McpPolicyValidationError,
  );
});

test("normalizeStoredMcpPolicy upgrades legacy v1 category rateLimits and merges partial v2 overrides", () => {
  const upgradedFromV1 = normalizeStoredMcpPolicy({
    accessMode: "public",
    tools: {
      solve_schedule: { enabled: false, points: 1.5 },
      query_skills: { enabled: true, points: 0 },
    },
    rateLimits: {
      metadataPerMin: 90,
      readOnlyPaidPerMin: 80,
      readOnlyFreePerMin: 12,
      readOnlyFreePerHour: 40,
      analysisPerMin: 45,
      analysisMaxConcurrent: 4,
      solveMaxConcurrentPerUser: 2,
      solveMaxConcurrentGlobal: 3,
      solvePer10MinPerUser: 8,
      ipFallbackEnabled: false,
      ipFallbackPerMin: 250,
    },
  });
  assert.equal(upgradedFromV1.schemaVersion, 2);
  assert.equal(upgradedFromV1.accessMode, "public");
  assert.equal(upgradedFromV1.endpoints.account.rateLimitCount, 90);
  assert.equal(upgradedFromV1.endpoints.tools.rateLimitCount, 90);
  assert.equal(upgradedFromV1.tools.query_skills.rateLimitCount, 80);
  assert.equal(upgradedFromV1.tools.calculate_mastery.rateLimitCount, 45);
  assert.equal(upgradedFromV1.tools.calculate_mastery.maxConcurrentPerUser, 4);
  assert.equal(upgradedFromV1.tools.solve_schedule.enabled, false);
  assert.equal(upgradedFromV1.tools.solve_schedule.points, 1.5);
  assert.equal(upgradedFromV1.tools.solve_schedule.maxConcurrentPerUser, 2);
  assert.equal(upgradedFromV1.tools.solve_schedule.maxConcurrentGlobal, 3);
  assert.equal(upgradedFromV1.tools.solve_schedule.rateLimitCount, 8);
  assert.equal(upgradedFromV1.tools.solve_schedule.rateLimitWindowSeconds, 600);
  assert.deepEqual(upgradedFromV1.globalGuards, {
    zeroBalanceFreePerMin: 12,
    zeroBalanceFreePerHour: 40,
    ipFallbackEnabled: false,
    ipFallbackPerMin: 250,
  });

  const mergedV2 = normalizeStoredMcpPolicy({
    schemaVersion: 2,
    accessMode: "admin",
    endpoints: {
      account: { enabled: false, maxConcurrentPerUser: 2, maxConcurrentGlobal: 20, rateLimitCount: 30, rateLimitWindowSeconds: 60 },
    },
    tools: {
      calculate_recruitment: {
        enabled: true,
        points: 0.2,
        maxConcurrentPerUser: 2,
        maxConcurrentGlobal: 10,
        rateLimitCount: 25,
        rateLimitWindowSeconds: 120,
      },
    },
  });
  assert.equal(mergedV2.endpoints.account.enabled, false);
  assert.equal(mergedV2.endpoints.tools.enabled, true);
  assert.equal(mergedV2.tools.calculate_recruitment.maxConcurrentPerUser, 2);
  assert.equal(mergedV2.tools.calculate_recruitment.rateLimitWindowSeconds, 120);
  assert.equal(mergedV2.tools.calculate_mastery.maxConcurrentPerUser, 5);
});

test("canAccessMcpApi honors disabled, admin, and public access modes", () => {
  assert.equal(canAccessMcpApi("disabled", true), false);
  assert.equal(canAccessMcpApi("disabled", false), false);
  assert.equal(canAccessMcpApi("admin", true), true);
  assert.equal(canAccessMcpApi("admin", false), false);
  assert.equal(canAccessMcpApi("public", true), true);
  assert.equal(canAccessMcpApi("public", false), true);
});

test("applyMcpPolicyBatchPatch updates selected tools and endpoints partially while clamping safety caps", () => {
  const base = defaultMcpApiPolicy({});

  // Partial update across readonly + solve_schedule + account endpoint.
  const res = applyMcpPolicyBatchPatch(base, {
    toolNames: ["query_skills", "kb_read", "solve_schedule"],
    endpointNames: ["account"],
    maxConcurrentPerUser: 8,
    maxConcurrentGlobal: 60,
    rateLimitCount: 90,
    rateLimitWindowSeconds: 120,
  });

  assert.deepEqual(res.updatedTools, ["query_skills", "kb_read", "solve_schedule"]);
  assert.deepEqual(res.updatedEndpoints, ["account"]);
  // solve_schedule maxConcurrentLimit is 4, so both user/global clamp safely to 4.
  assert.deepEqual(res.clampedTargets, ["solve_schedule"]);
  assert.equal(res.policy.tools.solve_schedule.maxConcurrentPerUser, 4);
  assert.equal(res.policy.tools.solve_schedule.maxConcurrentGlobal, 4);
  assert.equal(res.policy.tools.solve_schedule.points, 1); // untouched
  assert.equal(res.policy.tools.solve_schedule.rateLimitCount, 90);
  assert.equal(res.policy.tools.solve_schedule.rateLimitWindowSeconds, 120);
  assert.equal(res.policy.tools.query_skills.maxConcurrentPerUser, 8);
  assert.equal(res.policy.tools.query_skills.maxConcurrentGlobal, 60);
  assert.equal(res.policy.tools.resolve_operator.maxConcurrentPerUser, 10); // unselected untouched
  assert.equal(res.policy.endpoints.account.maxConcurrentPerUser, 8);
  assert.equal(res.policy.endpoints.account.maxConcurrentGlobal, 60);
  assert.equal(res.policy.endpoints.tools.maxConcurrentPerUser, 10); // unselected untouched

  // Lowering only global concurrency below existing per-user concurrency clamps per-user safely.
  const lowered = applyMcpPolicyBatchPatch(base, {
    toolNames: ["query_skills"],
    maxConcurrentGlobal: 5,
  });
  assert.equal(lowered.policy.tools.query_skills.maxConcurrentGlobal, 5);
  assert.equal(lowered.policy.tools.query_skills.maxConcurrentPerUser, 5);
  assert.deepEqual(lowered.clampedTargets, ["query_skills"]);

  // Raising only per-user concurrency above existing global raises global within safety limit.
  const raised = applyMcpPolicyBatchPatch(base, {
    toolNames: ["calculate_mastery"],
    maxConcurrentPerUser: 80,
  });
  assert.equal(raised.policy.tools.calculate_mastery.maxConcurrentPerUser, 80);
  assert.equal(raised.policy.tools.calculate_mastery.maxConcurrentGlobal, 80);

  // Reject invalid batch combinations.
  assert.throws(
    () => applyMcpPolicyBatchPatch(base, {
      toolNames: ["query_skills"],
      maxConcurrentPerUser: 20,
      maxConcurrentGlobal: 10,
    }),
    McpPolicyValidationError,
  );
  assert.throws(
    () => applyMcpPolicyBatchPatch(base, {
      toolNames: ["query_skills"],
      points: 0.12345,
    }),
    McpPolicyValidationError,
  );
});

test("M3 regression: getMcpApiPolicy fails closed on cold DB error and retains last-known policy on transient DB outage", async () => {
  resetMcpPolicyCacheState();
  const envPublic = { DATABASE_URL: "postgres://unused", MCP_API_ACCESS_MODE: "public" };

  // Cold DB outage must fail CLOSED to "disabled" even if env sets MCP_API_ACCESS_MODE=public.
  const coldFallback = await getMcpApiPolicy({
    forceRefresh: true,
    env: envPublic,
    loadRow: async () => { throw new Error("db unreachable"); },
  });
  assert.equal(coldFallback.policy.accessMode, "disabled");

  // Once a valid DB policy is loaded (admin mode, solve_schedule = 5 points)...
  const stored = defaultMcpApiPolicy({});
  stored.accessMode = "admin";
  stored.tools.solve_schedule.points = 5;
  const loaded = await getMcpApiPolicy({
    forceRefresh: true,
    env: envPublic,
    loadRow: async () => ({ value: stored, updatedAt: new Date("2027-01-01T10:00:00.000Z") }),
  });
  assert.equal(loaded.policy.accessMode, "admin");
  assert.equal(loaded.policy.tools.solve_schedule.points, 5);

  // ...a subsequent DB outage retains the last-known valid policy instead of reverting to default public/1pt!
  const staleProtected = await getMcpApiPolicy({
    forceRefresh: true,
    env: envPublic,
    loadRow: async () => { throw new Error("db timeout"); },
  });
  assert.equal(staleProtected.policy.accessMode, "admin");
  assert.equal(staleProtected.policy.tools.solve_schedule.points, 5);
  assert.equal(staleProtected.updatedAt, "2027-01-01T10:00:00.000Z");

  resetMcpPolicyCacheState();
});
