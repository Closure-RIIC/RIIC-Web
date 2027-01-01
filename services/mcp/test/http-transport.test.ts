import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  RIIC_GATEWAY_CLIENT_IP_HEADER,
  RIIC_GATEWAY_SECRET_HEADER,
  RiicWebClient,
} from "../src/adapters/riic-web-client.ts";
import { UpstreamCircuitBreaker } from "../src/governance/circuit-breaker.ts";
import { StructuredLogger } from "../src/governance/logger.ts";
import { GovernanceMetrics } from "../src/governance/metrics.ts";
import { GovernancePipeline } from "../src/governance/pipeline.ts";
import { extractClientIp, startHttpTransport } from "../src/transports/http.ts";

const USER_KEY = `riic_api_${"d".repeat(64)}`;
const GATEWAY_SECRET = "riic-shared-gateway-secret-9999";

test("Streamable HTTP transport enforces Bearer auth, CORS origin, healthz, and per-caller forwarding", async () => {
  const upstreamHeaders: Array<Record<string, string>> = [];

  const webClient = new RiicWebClient({
    baseUrl: "https://riic.example.com",
    gatewaySharedSecret: GATEWAY_SECRET,
    fetchImpl: async (input, init) => {
      upstreamHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
      const url = String(input);
      if (url.endsWith("/api/v1/tools")) {
        return Response.json({
          success: true,
          requestId: "r-http-tools",
          data: {
            version: "v1",
            pointValueRmb: 0.1,
            tools: [{
              name: "query_skills",
              title: "基建技能查询",
              titleEn: "Query base skills",
              description: "查询技能。",
              category: "readonly",
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
              pricing: { points: 0, currency: "points" },
              limits: { maxConcurrentPerUser: 10, rateLimitCount: 120, rateLimitWindowSeconds: 60 },
              annotations: { readOnlyHint: true, idempotentHint: true, supportsCustomOperbox: false },
            }],
          },
        });
      }
      return Response.json({
        success: true,
        requestId: "r-http-invoke",
        data: {
          tool: "query_skills",
          result: { matchedCount: 3 },
          billing: { chargedPoints: 0, usageId: null, remainingPoints: 5 },
        },
      });
    },
  });

  const governance = new GovernancePipeline({
    logger: new StructuredLogger({ level: "error", sink: { write: () => undefined } }),
    metrics: new GovernanceMetrics(),
    circuitBreaker: new UpstreamCircuitBreaker(),
  });

  const running = await startHttpTransport({
    config: {
      transport: "http",
      apiBaseUrl: "https://riic.example.com",
      host: "127.0.0.1",
      port: 0,
      mcpPath: "/mcp",
      gatewaySharedSecret: GATEWAY_SECRET,
      trustProxy: true,
      trustProxyHeader: "x-forwarded-for",
      trustProxyHops: 1,
      maxBodyBytes: 1_048_576,
      allowedOrigins: ["https://allowed.example.com"],
      logLevel: "error",
      toolsCacheTtlMs: 0,
      readTimeoutMs: 5_000,
      invokeTimeoutMs: 10_000,
      circuitFailureThreshold: 5,
      circuitCooldownMs: 15_000,
    },
    client: webClient,
    governance,
  });

  try {
    // 1. /healthz works without auth and omits internal metrics by default.
    const healthRes = await fetch(running.healthUrl);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json() as { ok: boolean; circuit: string; metrics?: unknown };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.circuit, "closed");
    assert.equal(healthJson.metrics, undefined);

    // 1b. /healthz includes metrics only when valid X-RIIC-Gateway-Secret is provided.
    const authHealthRes = await fetch(running.healthUrl, {
      headers: { [RIIC_GATEWAY_SECRET_HEADER]: GATEWAY_SECRET },
    });
    assert.equal(authHealthRes.status, 200);
    const authHealthJson = await authHealthRes.json() as { metrics?: { totalCalls: number } };
    assert.equal(typeof authHealthJson.metrics?.totalCalls, "number");

    // 1c. Raw TCP request with malformed Host header must NEVER crash the server (C1 regression).
    const rawResponse = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port: running.port }, () => {
        socket.write("GET /healthz HTTP/1.1\r\nHost: bad:host:invalid\r\nConnection: close\r\n\r\n");
      });
      const chunks: Buffer[] = [];
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      socket.on("error", reject);
    });
    assert.match(rawResponse, /^HTTP\/1\.1 200 OK/);

    // 2. Missing Bearer rejected with 401 before touching upstream.
    const unauthRes = await fetch(running.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(unauthRes.status, 401);
    assert.match(unauthRes.headers.get("www-authenticate") ?? "", /Bearer/);

    // 3. Disallowed Origin rejected with 403.
    const badOriginRes = await fetch(running.mcpUrl, {
      method: "POST",
      headers: {
        Origin: "https://evil.example.com",
        Authorization: `Bearer ${USER_KEY}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(badOriginRes.status, 403);
    assert.equal(upstreamHeaders.length, 0);

    // 4. Official MCP StreamableHTTPClientTransport round-trip forwards Bearer + trusted rightmost client IP
    //    and IGNORES spoofed CF-Connecting-IP / X-Real-IP under default x-forwarded-for mode (N3 regression).
    const transport = new StreamableHTTPClientTransport(new URL(running.mcpUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${USER_KEY}`,
          "CF-Connecting-IP": "198.51.100.99",
          "X-Real-IP": "198.51.100.88",
          "X-Forwarded-For": "1.2.3.4, 198.51.100.44",
        },
      },
    });
    const mcpClient = new Client({ name: "http-test-client", version: "1.0.0" });
    await mcpClient.connect(transport);
    try {
      const tools = await mcpClient.listTools();
      assert.deepEqual(tools.tools.map((t) => t.name), ["get_account_info", "query_skills"]);

      const result = await mcpClient.callTool({ name: "query_skills", arguments: { query: "银灰" } });
      assert.equal(result.isError, undefined);
      assert.match((result.content as Array<{ text: string }>)[0]!.text, /"matchedCount": 3/);
    } finally {
      await mcpClient.close();
    }

    assert.equal(upstreamHeaders.length >= 2, true);
    for (const hdr of upstreamHeaders) {
      assert.equal(hdr.authorization, `Bearer ${USER_KEY}`);
      assert.equal(hdr[RIIC_GATEWAY_SECRET_HEADER.toLowerCase()], GATEWAY_SECRET);
      assert.equal(hdr[RIIC_GATEWAY_CLIENT_IP_HEADER.toLowerCase()], "198.51.100.44");
    }

    // 5. Invalid JSON returns 400 and oversized body returns 413 without touching upstream.
    const beforeCount = upstreamHeaders.length;
    const badJsonRes = await fetch(running.mcpUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${USER_KEY}`,
        "Content-Type": "application/json",
      },
      body: "{not-json",
    });
    assert.equal(badJsonRes.status, 400);

    const bigBodyRes = await fetch(running.mcpUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${USER_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pad: "x".repeat(1_050_000) }),
    });
    assert.equal(bigBodyRes.status, 413);
    assert.equal(upstreamHeaders.length, beforeCount);
  } finally {
    await running.close();
  }
});

test("extractClientIp honors only the explicitly configured proxy header and prevents vendor header spoofing (N3)", () => {
  const fakeReq = (headers: Record<string, string>, remoteAddress = "127.0.0.1"): IncomingMessage =>
    ({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage;

  // Default mode ("x-forwarded-for") completely ignores spoofed CF-Connecting-IP and X-Real-IP!
  assert.equal(
    extractClientIp(
      fakeReq({
        "cf-connecting-ip": "198.51.100.99",
        "x-real-ip": "198.51.100.88",
        "x-forwarded-for": "1.2.3.4, 198.51.100.44",
      }),
      true,
      1,
      "x-forwarded-for",
    ),
    "198.51.100.44",
  );
  assert.equal(
    extractClientIp(fakeReq({ "x-forwarded-for": "1.2.3.4, 198.51.100.44, 10.0.0.1" }), true, 2, "x-forwarded-for"),
    "198.51.100.44",
  );
  // Explicit cf-connecting-ip mode reads ONLY cf-connecting-ip.
  assert.equal(
    extractClientIp(
      fakeReq({ "cf-connecting-ip": "203.0.113.5", "x-real-ip": "198.51.100.9", "x-forwarded-for": "1.1.1.1" }),
      true,
      1,
      "cf-connecting-ip",
    ),
    "203.0.113.5",
  );
  // Explicit x-real-ip mode reads ONLY x-real-ip (ignoring spoofed CF header).
  assert.equal(
    extractClientIp(
      fakeReq({ "cf-connecting-ip": "203.0.113.99", "x-real-ip": "198.51.100.9", "x-forwarded-for": "1.1.1.1" }),
      true,
      1,
      "x-real-ip",
    ),
    "198.51.100.9",
  );
  // Untrusted proxy ignores all forwarding headers.
  assert.equal(
    extractClientIp(fakeReq({ "cf-connecting-ip": "203.0.113.99", "x-forwarded-for": "1.2.3.4" }, "::ffff:192.0.2.10"), false, 1),
    "192.0.2.10",
  );
});
