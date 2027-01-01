#!/usr/bin/env node
import { RiicWebClient } from "../adapters/riic-web-client.ts";
import { ConfigError, parseStdioConfig } from "../config/env.ts";
import { UpstreamCircuitBreaker } from "../governance/circuit-breaker.ts";
import { StructuredLogger } from "../governance/logger.ts";
import { GovernanceMetrics } from "../governance/metrics.ts";
import { GovernancePipeline } from "../governance/pipeline.ts";
import { RIIC_MCP_SERVER_NAME, RIIC_MCP_SERVER_VERSION } from "../protocol/mcp-server.ts";
import { startStdioTransport } from "../transports/stdio.ts";

function printHelp(): void {
  process.stderr.write([
    `${RIIC_MCP_SERVER_NAME} v${RIIC_MCP_SERVER_VERSION} — RIIC-Web MCP Stdio Adapter`,
    "",
    "环境变量：",
    "  RIIC_API_BASE_URL   必填，RIIC-Web 服务地址（例如 https://your-domain.com 或 http://127.0.0.1:5175）",
    "  RIIC_API_KEY        必填，在 RIIC-Web /api-keys 创建的个人开放 API 密钥（riic_api_...）",
    "  RIIC_LOG_LEVEL      可选，debug | info | warn | error（默认 info，日志输出到 stderr）",
    "",
    "命令行参数：",
    "  --base-url <url>    覆盖 RIIC_API_BASE_URL",
    "  --api-key <key>     覆盖 RIIC_API_KEY",
    "  --log-level <lvl>   覆盖 RIIC_LOG_LEVEL",
    "  --version           输出版本号",
    "  --help              输出此帮助",
    "",
  ].join("\n"));
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    process.exit(0);
  }
  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`${RIIC_MCP_SERVER_VERSION}\n`);
    process.exit(0);
  }

  let config;
  try {
    config = parseStdioConfig(process.env, args);
  } catch (error) {
    process.stderr.write(`${error instanceof ConfigError ? error.message : String(error)}\n`);
    process.exit(1);
  }

  const logger = new StructuredLogger({
    level: config.logLevel,
    baseFields: { service: RIIC_MCP_SERVER_NAME, version: RIIC_MCP_SERVER_VERSION },
  });
  const governance = new GovernancePipeline({
    logger,
    metrics: new GovernanceMetrics(),
    circuitBreaker: new UpstreamCircuitBreaker({
      failureThreshold: config.circuitFailureThreshold,
      cooldownMs: config.circuitCooldownMs,
    }),
  });
  const client = new RiicWebClient({
    baseUrl: config.apiBaseUrl,
    toolsCacheTtlMs: config.toolsCacheTtlMs,
    readTimeoutMs: config.readTimeoutMs,
    invokeTimeoutMs: config.invokeTimeoutMs,
  });

  const running = await startStdioTransport({
    apiKey: config.apiKey,
    client,
    governance,
  });

  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info("mcp_shutdown_signal", { signal });
    void running.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  process.stderr.write(`[riic-mcp] Fatal startup error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
