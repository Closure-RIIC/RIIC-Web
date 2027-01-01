import assert from "node:assert/strict";
import test from "node:test";
import { RiicUpstreamError, type RiicToolsResponse } from "../src/adapters/riic-web-types.ts";
import { getRiicPrompt, listRiicPrompts } from "../src/domain/prompts.ts";
import { listRiicResources, readRiicResource, RIIC_ACCOUNT_RESOURCE_URI } from "../src/domain/resources.ts";
import { ACCOUNT_TOOL_NAME, buildMcpTools } from "../src/domain/tool-catalog.ts";
import { dispatchToolCall, formatToolErrorResult } from "../src/domain/tool-dispatcher.ts";
import { CircuitOpenError } from "../src/governance/circuit-breaker.ts";

const SAMPLE_CATALOG: RiicToolsResponse = {
  version: "v1",
  pointValueRmb: 0.1,
  tools: [
    {
      name: "query_skills",
      title: "基建技能查询",
      titleEn: "Query base skills",
      description: "查询基建技能原文。",
      category: "readonly",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      pricing: { points: 0, currency: "points" },
      limits: { maxConcurrentPerUser: 10, rateLimitCount: 120, rateLimitWindowSeconds: 60 },
      annotations: { readOnlyHint: true, idempotentHint: true, supportsCustomOperbox: false },
    },
    {
      name: "solve_schedule",
      title: "基建排班求解",
      titleEn: "Solve base schedule",
      description: "执行基建排班求解。",
      category: "compute",
      inputSchema: { type: "object", properties: { layoutPreset: { type: "string" } } },
      pricing: { points: 1, currency: "points" },
      limits: { maxConcurrentPerUser: 1, rateLimitCount: 10, rateLimitWindowSeconds: 600 },
      annotations: { readOnlyHint: true, idempotentHint: false, supportsCustomOperbox: true },
    },
  ],
};

test("buildMcpTools prepends get_account_info and attaches live pricing & operbox hints", () => {
  const tools = buildMcpTools(SAMPLE_CATALOG);
  assert.equal(tools.length, 3);
  assert.equal(tools[0]?.name, ACCOUNT_TOOL_NAME);
  assert.match(tools[1]!.description ?? "", /免费 · 0 积分/);
  assert.match(tools[2]!.description ?? "", /收费：1 积分\/次/);
  assert.match(tools[2]!.description ?? "", /operbox/);
});

test("dispatchToolCall routes built-in account lookup and dynamic Web tool invocations cleanly", async () => {
  const fakeClient = {
    getAccount: async () => ({
      key: { id: "k1", name: "Test", keyPrefix: "riic_api_aaaa", scopes: ["tools:invoke"], expiresAt: null },
      wallet: { paidPoints: 10, monthlyPoints: 5, monthlyExpiresAt: null, totalPoints: 15, reservedPoints: 0 },
      rateLimitTier: "paid" as const,
      endpoints: {},
      tools: {},
      capabilities: { sklandLiveSync: false, cloudMaaBox: true },
    }),
    listTools: async () => SAMPLE_CATALOG,
    invokeTool: async (_ctx: unknown, toolName: string, args: Record<string, unknown>) => ({
      tool: toolName,
      result: { echo: args },
      billing: { chargedPoints: 0.1, usageId: "u-1", remainingPoints: 14.9 },
    }),
  };

  const ctx = {
    apiKey: `riic_api_${"a".repeat(64)}`,
    requestId: "r-1",
    idempotencyKey: "mcp_1234567890123456",
    transport: "stdio" as const,
  };

  const acc = await dispatchToolCall(fakeClient, ctx, ACCOUNT_TOOL_NAME, {});
  assert.equal(acc.meta?.chargedPoints, 0);
  assert.equal((acc.value.structuredContent as { tool?: string }).tool, ACCOUNT_TOOL_NAME);

  const calc = await dispatchToolCall(fakeClient, ctx, "calculate_recruitment", { tags: ["资深干员"] });
  assert.equal(calc.meta?.chargedPoints, 0.1);
  assert.equal(calc.meta?.usageId, "u-1");
  assert.match(String((calc.value.content[0] as { text: string }).text), /14\.9/);

  const resList = listRiicResources();
  assert.equal(resList.length, 2);
  const resRead = await readRiicResource(fakeClient, ctx, RIIC_ACCOUNT_RESOURCE_URI);
  assert.equal(resRead.contents[0]?.mimeType, "application/json");

  assert.equal(listRiicPrompts().length, 3);
  const prompt = getRiicPrompt("riic_schedule_workflow", { goal: "243 常规排班" });
  assert.match((prompt.messages[0]?.content as { text: string }).text, /preview_solve_defaults/);
});

test("formatToolErrorResult produces actionable guidance for 402, 429, 500, and circuit-open errors", () => {
  const err402 = formatToolErrorResult(
    new RiicUpstreamError({ status: 402, code: "AIC-BILLING-4101", message: "积分不足" }),
    "solve_schedule",
  );
  assert.equal(err402.isError, true);
  assert.match((err402.content[0] as { text: string }).text, /\/billing/);

  const err429 = formatToolErrorResult(
    new RiicUpstreamError({ status: 429, code: "AIC-RATE-6001", message: "限流", retryAfter: 7 }),
    "query_skills",
  );
  assert.match((err429.content[0] as { text: string }).text, /7 秒/);

  const err500 = formatToolErrorResult(
    new RiicUpstreamError({ status: 502, code: "AIC-PLAN-3004", message: "求解异常", requestId: "req-xyz" }),
    "solve_schedule",
  );
  assert.match((err500.content[0] as { text: string }).text, /自动全额退费/);
  assert.match((err500.content[0] as { text: string }).text, /req-xyz/);

  const errCircuit = formatToolErrorResult(new CircuitOpenError(12), "query_skills");
  assert.match((errCircuit.content[0] as { text: string }).text, /12 秒/);
});
