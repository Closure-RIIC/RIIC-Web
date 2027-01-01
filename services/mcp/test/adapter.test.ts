import assert from "node:assert/strict";
import test from "node:test";
import {
  RIIC_GATEWAY_CLIENT_IP_HEADER,
  RIIC_GATEWAY_SECRET_HEADER,
  RiicWebClient,
} from "../src/adapters/riic-web-client.ts";
import { RiicUpstreamError } from "../src/adapters/riic-web-types.ts";

const KEY_A = `riic_api_${"a".repeat(64)}`;
const KEY_B = `riic_api_${"b".repeat(64)}`;

test("RiicWebClient isolates tool catalog cache per API key and forwards trusted gateway IP headers", async () => {
  const seenRequests: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    seenRequests.push({ url, headers, body: typeof init?.body === "string" ? init.body : undefined });

    if (url.endsWith("/api/v1/tools")) {
      const isKeyA = headers.authorization === `Bearer ${KEY_A}`;
      return Response.json({
        success: true,
        requestId: "req-tools",
        data: {
          version: "v1",
          pointValueRmb: 0.1,
          tools: isKeyA ? [{ name: "solve_schedule" }] : [{ name: "query_skills" }],
        },
      });
    }
    return Response.json({
      success: true,
      requestId: "req-invoke",
      data: {
        tool: "query_skills",
        result: { matchedCount: 2 },
        billing: { chargedPoints: 0, usageId: null, remainingPoints: 10 },
      },
    });
  };

  const client = new RiicWebClient({
    baseUrl: "https://riic.example.com/",
    gatewaySharedSecret: "gateway-secret-1234567890",
    toolsCacheTtlMs: 60_000,
    fetchImpl: fakeFetch,
  });

  // First fetch for KEY_A populates KEY_A's cache; second hits cache.
  const toolsA1 = await client.listTools({ apiKey: KEY_A, requestId: "r1", clientIp: "203.0.113.10" });
  const toolsA2 = await client.listTools({ apiKey: KEY_A, requestId: "r2", clientIp: "203.0.113.10" });
  assert.equal(toolsA1.tools[0]?.name, "solve_schedule");
  assert.equal(toolsA2.tools[0]?.name, "solve_schedule");
  assert.equal(seenRequests.length, 1);

  // KEY_B must NOT hit KEY_A's cache!
  const toolsB = await client.listTools({ apiKey: KEY_B, requestId: "r3", clientIp: "198.51.100.7" });
  assert.equal(toolsB.tools[0]?.name, "query_skills");
  assert.equal(seenRequests.length, 2);

  // Trusted gateway headers must be sent on valid IP.
  assert.equal(seenRequests[0]!.headers[RIIC_GATEWAY_SECRET_HEADER.toLowerCase()], "gateway-secret-1234567890");
  assert.equal(seenRequests[0]!.headers[RIIC_GATEWAY_CLIENT_IP_HEADER.toLowerCase()], "203.0.113.10");

  // Invoke tool passes { arguments } body and Idempotency-Key header.
  const invoke = await client.invokeTool(
    { apiKey: KEY_B, requestId: "r4", clientIp: "not-a-valid-ip" },
    "query_skills",
    { query: "银灰" },
    "idem_1234567890123456",
  );
  assert.equal(invoke.result.matchedCount, 2);
  const lastReq = seenRequests[2]!;
  assert.equal(lastReq.url, "https://riic.example.com/api/v1/tools/query_skills/invoke");
  assert.equal(lastReq.headers["idempotency-key"], "idem_1234567890123456");
  assert.equal(lastReq.headers[RIIC_GATEWAY_CLIENT_IP_HEADER.toLowerCase()], undefined);
  assert.deepEqual(JSON.parse(lastReq.body!), { arguments: { query: "银灰" } });
});

test("RiicWebClient decodes upstream error envelopes, fieldErrors, and Retry-After headers", async () => {
  const client = new RiicWebClient({
    baseUrl: "https://riic.example.com",
    fetchImpl: async () => Response.json(
      {
        success: false,
        requestId: "req-429",
        error: {
          code: "AIC-RATE-6001",
          message: "请求过于频繁",
          retryable: true,
        },
      },
      { status: 429, headers: { "Retry-After": "12", "X-Request-Id": "req-429" } },
    ),
  });

  await assert.rejects(
    () => client.getAccount({ apiKey: KEY_A, requestId: "r1" }),
    (error: unknown) => (
      error instanceof RiicUpstreamError
      && error.status === 429
      && error.code === "AIC-RATE-6001"
      && error.retryAfter === 12
      && error.requestId === "req-429"
      && !error.isTransientUpstreamOutage()
    ),
  );
});

test("RiicWebClient invalidates cached tool catalog immediately on 404 / AIC-AUTH-2007 / 402 invoke errors", async () => {
  let toolsFetches = 0;
  const client = new RiicWebClient({
    baseUrl: "https://riic.example.com",
    toolsCacheTtlMs: 60_000,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v1/tools")) {
        toolsFetches += 1;
        return Response.json({
          success: true,
          requestId: `req-tools-${toolsFetches}`,
          data: { version: "v1", pointValueRmb: 0.1, tools: toolsFetches === 1 ? [{ name: "query_skills" }] : [] },
        });
      }
      return Response.json(
        {
          success: false,
          requestId: "req-disabled",
          error: { code: "AIC-AUTH-2007", message: "工具已暂停", retryable: false },
        },
        { status: 404 },
      );
    },
  });

  const first = await client.listTools({ apiKey: KEY_A, requestId: "r1" });
  assert.equal(first.tools.length, 1);
  assert.equal(toolsFetches, 1);

  await assert.rejects(
    () => client.invokeTool({ apiKey: KEY_A, requestId: "r2" }, "query_skills", {}, "idem_1234567890123456"),
    RiicUpstreamError,
  );

  // Cache for KEY_A should be invalidated immediately despite 60s TTL.
  const second = await client.listTools({ apiKey: KEY_A, requestId: "r3" });
  assert.equal(second.tools.length, 0);
  assert.equal(toolsFetches, 2);
});
