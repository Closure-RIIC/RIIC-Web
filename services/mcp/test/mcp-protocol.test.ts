import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RiicWebClient } from "../src/adapters/riic-web-client.ts";
import { UpstreamCircuitBreaker } from "../src/governance/circuit-breaker.ts";
import { StructuredLogger } from "../src/governance/logger.ts";
import { GovernanceMetrics } from "../src/governance/metrics.ts";
import { GovernancePipeline } from "../src/governance/pipeline.ts";
import { createRiicMcpServer } from "../src/protocol/mcp-server.ts";

const VALID_KEY = `riic_api_${"c".repeat(64)}`;

test("MCP protocol server handles initialize, tools, resources, and prompts over InMemoryTransport", async () => {
  const webClient = new RiicWebClient({
    baseUrl: "https://riic.example.com",
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v1/tools")) {
        return Response.json({
          success: true,
          requestId: "r-tools",
          data: {
            version: "v1",
            pointValueRmb: 0.1,
            tools: [{
              name: "query_skills",
              title: "基建技能查询",
              titleEn: "Query base skills",
              description: "查询基建技能。",
              category: "readonly",
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
              pricing: { points: 0, currency: "points" },
              limits: { maxConcurrentPerUser: 10, rateLimitCount: 120, rateLimitWindowSeconds: 60 },
              annotations: { readOnlyHint: true, idempotentHint: true, supportsCustomOperbox: false },
            }],
          },
        });
      }
      if (url.endsWith("/api/v1/account")) {
        return Response.json({
          success: true,
          requestId: "r-acc",
          data: {
            key: { id: "k1", name: "Local", keyPrefix: "riic_api_cccccccc", scopes: ["tools:invoke"], expiresAt: null },
            wallet: { paidPoints: 20, monthlyPoints: 0, monthlyExpiresAt: null, totalPoints: 20, reservedPoints: 0 },
            rateLimitTier: "paid",
            endpoints: {},
            tools: {},
            capabilities: { sklandLiveSync: false, cloudMaaBox: false },
          },
        });
      }
      if (!url.endsWith("/api/v1/tools/query_skills/invoke")) {
        return Response.json(
          {
            success: false,
            requestId: "r-unknown",
            error: { code: "AIC-DATA-8004", message: "未知工具", retryable: false },
          },
          { status: 404 },
        );
      }
      return Response.json({
        success: true,
        requestId: "r-call",
        data: {
          tool: "query_skills",
          result: { matchedCount: 1, items: [{ name: "银灰" }] },
          billing: { chargedPoints: 0, usageId: null, remainingPoints: 20 },
        },
      });
    },
  });

  const governance = new GovernancePipeline({
    logger: new StructuredLogger({ level: "error", sink: { write: () => undefined } }),
    metrics: new GovernanceMetrics(),
    circuitBreaker: new UpstreamCircuitBreaker(),
  });

  const server = createRiicMcpServer({
    client: webClient,
    governance,
    caller: { transport: "stdio", apiKey: VALID_KEY },
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);

  try {
    assert.match(client.getInstructions() ?? "", /免费只读优先/);

    const listedTools = await client.listTools();
    assert.deepEqual(listedTools.tools.map((t) => t.name), ["get_account_info", "query_skills"]);

    const callResult = await client.callTool({ name: "query_skills", arguments: { query: "银灰" } });
    assert.equal(callResult.isError, undefined);
    const textContent = (callResult.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    assert.match(textContent, /银灰/);

    const resources = await client.listResources();
    assert.equal(resources.resources.length, 2);
    const readRes = await client.readResource({ uri: "riic://account" });
    assert.match((readRes.contents[0] as { text: string }).text, /"totalPoints": 20/);

    const prompts = await client.listPrompts();
    assert.equal(prompts.prompts.length, 3);
    const prompt = await client.getPrompt({ name: "riic_base_qa", arguments: { question: "夕和令怎么配队" } });
    assert.match((prompt.messages[0]?.content as { text: string }).text, /kb_route/);

    // Probe M1: arbitrary unknown resource URIs & unknown tool names must normalize cleanly without leaking keys.
    for (let i = 0; i < 15; i += 1) {
      await assert.rejects(() => client.readResource({ uri: `riic://leak-probe-${i}` }));
      const res = await client.callTool({ name: `fake_tool_${i}`, arguments: {} });
      assert.equal(res.isError, true);
    }
    const targets = Object.keys(governance.metrics.snapshot().byTarget);
    assert.equal(targets.some((t) => t.includes("leak-probe-")), false);
    assert.equal(targets.some((t) => t.includes("fake_tool_")), false);
    assert.equal(targets.includes("read_resource:unknown_resource"), true);
    assert.equal(targets.includes("call_tool:unknown_tool"), true);
  } finally {
    await client.close();
    await server.close();
  }
});

test("M1 cold-call regression: calling a standard RIIC tool before tools/list records real tool metric target", async () => {
  const coldClient = new RiicWebClient({
    baseUrl: "https://riic.example.com",
    fetchImpl: async () => Response.json({
      success: true,
      requestId: "r-cold",
      data: {
        tool: "query_skills",
        result: { matchedCount: 1 },
        billing: { chargedPoints: 0, usageId: null, remainingPoints: 10 },
      },
    }),
  });
  const metrics = new GovernanceMetrics();
  const governance = new GovernancePipeline({
    logger: new StructuredLogger({ level: "error", sink: { write: () => undefined } }),
    metrics,
    circuitBreaker: new UpstreamCircuitBreaker(),
  });
  const server = createRiicMcpServer({
    client: coldClient,
    governance,
    caller: { transport: "http", apiKey: VALID_KEY },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const mcpClient = new Client({ name: "cold-client", version: "1.0.0" });
  await mcpClient.connect(clientTransport);
  try {
    // Call query_skills directly without calling listTools() first.
    const res = await mcpClient.callTool({ name: "query_skills", arguments: { query: "银灰" } });
    assert.equal(res.isError, undefined);
    const byTarget = metrics.snapshot().byTarget;
    assert.equal(byTarget["call_tool:query_skills"]?.calls, 1);
    assert.equal(byTarget["call_tool:unknown_tool"], undefined);
  } finally {
    await mcpClient.close();
    await server.close();
  }
});
