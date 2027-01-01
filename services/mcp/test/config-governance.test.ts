import assert from "node:assert/strict";
import test from "node:test";
import { RiicUpstreamError } from "../src/adapters/riic-web-types.ts";
import { ConfigError, parseHttpConfig, parseStdioConfig } from "../src/config/env.ts";
import {
  extractBearerFromHeader,
  GovernanceAuthError,
  maskApiKeyPrefix,
  validateApiKeyOrThrow,
} from "../src/governance/auth.ts";
import { CircuitOpenError, UpstreamCircuitBreaker } from "../src/governance/circuit-breaker.ts";
import { StructuredLogger } from "../src/governance/logger.ts";
import { GovernanceMetrics } from "../src/governance/metrics.ts";
import { GovernancePipeline } from "../src/governance/pipeline.ts";

const VALID_KEY = `riic_api_${"a".repeat(64)}`;

test("config parsers validate stdio and http env/flags strictly", () => {
  const stdio = parseStdioConfig(
    { RIIC_API_BASE_URL: "https://riic.example.com/", RIIC_API_KEY: VALID_KEY },
    ["--log-level", "debug"],
  );
  assert.equal(stdio.apiBaseUrl, "https://riic.example.com");
  assert.equal(stdio.apiKey, VALID_KEY);
  assert.equal(stdio.logLevel, "debug");

  assert.throws(() => parseStdioConfig({ RIIC_API_BASE_URL: "https://riic.example.com" }, []), ConfigError);
  assert.throws(() => parseStdioConfig({ RIIC_API_BASE_URL: "ftp://bad", RIIC_API_KEY: VALID_KEY }, []), ConfigError);
  assert.throws(() => parseStdioConfig({ RIIC_API_BASE_URL: "https://riic.example.com", RIIC_API_KEY: "riic_mcp_bad" }, []), ConfigError);

  const http = parseHttpConfig(
    {
      RIIC_API_BASE_URL: "http://127.0.0.1:5175/",
      RIIC_MCP_PORT: "3200",
      RIIC_GATEWAY_SHARED_SECRET: "shared-secret-at-least-16-chars",
      RIIC_TRUST_PROXY: "1",
      RIIC_TRUST_PROXY_HEADER: "x-real-ip",
      RIIC_TRUST_PROXY_HOPS: "2",
      RIIC_MCP_MAX_BODY_BYTES: "262144",
      RIIC_MCP_ALLOWED_ORIGINS: "https://app.example.com/path,http://localhost:3000",
    },
    ["--path", "/custom-mcp/"],
  );
  assert.equal(http.port, 3200);
  assert.equal(http.mcpPath, "/custom-mcp");
  assert.equal(http.trustProxy, true);
  assert.equal(http.trustProxyHeader, "x-real-ip");
  assert.equal(http.trustProxyHops, 2);
  assert.equal(http.maxBodyBytes, 262_144);
  assert.equal(http.toolsCacheTtlMs, 10_000);
  assert.deepEqual(http.allowedOrigins, ["https://app.example.com", "http://localhost:3000"]);

  const defaultHttp = parseHttpConfig({ RIIC_API_BASE_URL: "http://127.0.0.1:5175" }, []);
  assert.equal(defaultHttp.trustProxyHeader, "x-forwarded-for");

  assert.throws(
    () => parseHttpConfig({ RIIC_API_BASE_URL: "http://127.0.0.1:5175", RIIC_TRUST_PROXY_HEADER: "invalid-hdr" }, []),
    ConfigError,
  );

  assert.throws(
    () => parseHttpConfig({ RIIC_API_BASE_URL: "http://127.0.0.1:5175", RIIC_GATEWAY_SHARED_SECRET: "too-short" }, []),
    ConfigError,
  );
});

test("auth helpers extract Bearer tokens, validate format, and mask key prefixes", () => {
  assert.equal(extractBearerFromHeader(`Bearer ${VALID_KEY}`), VALID_KEY);
  assert.equal(extractBearerFromHeader(`bearer ${VALID_KEY}`), VALID_KEY);
  assert.equal(extractBearerFromHeader("Basic abc"), null);
  assert.equal(validateApiKeyOrThrow(VALID_KEY), VALID_KEY);
  assert.equal(maskApiKeyPrefix(VALID_KEY), "riic_api_aaaaaaaa...");
  assert.throws(() => validateApiKeyOrThrow(""), GovernanceAuthError);
  assert.throws(() => validateApiKeyOrThrow("riic_api_short"), GovernanceAuthError);
});

test("StructuredLogger scrubs full API keys and secret fields automatically", () => {
  const lines: string[] = [];
  const logger = new StructuredLogger({
    level: "debug",
    sink: { write: (line) => lines.push(line) },
  });

  logger.info("test_event", {
    apiKey: VALID_KEY,
    gatewaySecret: "top-secret-value",
    gatewaySecretEnabled: true,
    note: `leaked ${VALID_KEY} inside text`,
  });

  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.includes(VALID_KEY), false);
  assert.equal(lines[0]!.includes("top-secret-value"), false);
  const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.equal(parsed.apiKey, "[REDACTED]");
  assert.equal(parsed.gatewaySecret, "[REDACTED]");
  assert.equal(parsed.gatewaySecretEnabled, true);
  assert.match(String(parsed.note), /riic_api_aaaaaaaa\.\.\.\[REDACTED\]/);
});

test("GovernancePipeline trips circuit breaker only on upstream outages, never on 4xx business errors", async () => {
  let clock = 1_000;
  const breaker = new UpstreamCircuitBreaker({ failureThreshold: 2, cooldownMs: 10_000, now: () => clock });
  const metrics = new GovernanceMetrics();
  const logger = new StructuredLogger({ level: "error", sink: { write: () => undefined } });
  const pipeline = new GovernancePipeline({ logger, metrics, circuitBreaker: breaker });

  // Repeated 402 billing errors AND per-tool business 502/503 JSON errors must NEVER trip circuit breaker.
  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(
      () => pipeline.execute({
        caller: { transport: "http", apiKey: VALID_KEY },
        operation: "call_tool",
        target: "solve_schedule",
        run: async () => {
          throw new RiicUpstreamError({ status: 402, code: "AIC-BILLING-4101", message: "积分不足" });
        },
      }),
      RiicUpstreamError,
    );
  }
  for (let i = 0; i < 6; i += 1) {
    const status = i % 3 === 0 ? 503 : i % 3 === 1 ? 502 : 504;
    const code = status === 503 ? "AIC-DATA-8002" : status === 502 ? "AIC-PLAN-3004" : "AIC-PLAN-3003";
    await assert.rejects(
      () => pipeline.execute({
        caller: { transport: "http", apiKey: VALID_KEY },
        operation: "call_tool",
        target: status === 504 ? "solve_schedule" : "load_agent_skill",
        run: async () => {
          throw new RiicUpstreamError({
            status,
            code,
            message: "per-tool business JSON error / single-tool timeout",
            isNetworkFailure: false,
          });
        },
      }),
      RiicUpstreamError,
    );
  }
  assert.equal(breaker.getState(), "closed");

  // 2 consecutive 503 network outages open the breaker.
  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(
      () => pipeline.execute({
        caller: { transport: "http", apiKey: VALID_KEY },
        operation: "call_tool",
        target: "query_skills",
        run: async () => {
          throw new RiicUpstreamError({
            status: 503,
            code: "RIIC_MCP_UPSTREAM_UNREACHABLE",
            message: "down",
            isNetworkFailure: true,
          });
        },
      }),
      RiicUpstreamError,
    );
  }
  assert.equal(breaker.getState(), "open");

  await assert.rejects(
    () => pipeline.execute({
      caller: { transport: "http", apiKey: VALID_KEY },
      operation: "call_tool",
      target: "query_skills",
      run: async () => ({ value: "never" }),
    }),
    CircuitOpenError,
  );

  // After cooldown, half-open trial succeeds and closes circuit.
  clock += 10_001;
  assert.equal(breaker.getState(), "half_open");
  const ok = await pipeline.execute({
    caller: { transport: "http", apiKey: VALID_KEY },
    operation: "call_tool",
    target: "query_skills",
    run: async () => ({ value: "recovered" }),
  });
  assert.equal(ok, "recovered");
  assert.equal(breaker.getState(), "closed");
  assert.equal(metrics.snapshot().totalCalls, 14);
});

test("GovernanceMetrics caps distinct target keys and buckets overflow into _other", () => {
  const metrics = new GovernanceMetrics({ maxTargets: 3 });
  metrics.leave("tool_a", 10, false);
  metrics.leave("tool_b", 20, false);
  metrics.leave("tool_c", 30, true);
  metrics.leave("tool_d", 40, false);
  metrics.leave("tool_e", 50, true);

  const snap = metrics.snapshot();
  assert.equal(snap.totalCalls, 5);
  assert.deepEqual(Object.keys(snap.byTarget).sort(), ["_other", "tool_a", "tool_b", "tool_c"]);
  assert.equal(snap.byTarget._other?.calls, 2);
  assert.equal(snap.byTarget._other?.errors, 1);
});
