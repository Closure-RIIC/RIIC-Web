#!/usr/bin/env node
import { RiicWebClient } from "../adapters/riic-web-client.ts";
import { ConfigError, parseHttpConfig } from "../config/env.ts";
import { UpstreamCircuitBreaker } from "../governance/circuit-breaker.ts";
import { StructuredLogger } from "../governance/logger.ts";
import { GovernanceMetrics } from "../governance/metrics.ts";
import { GovernancePipeline } from "../governance/pipeline.ts";
import { RIIC_MCP_SERVER_NAME, RIIC_MCP_SERVER_VERSION } from "../protocol/mcp-server.ts";
import { startHttpTransport } from "../transports/http.ts";

function printHelp(): void {
  process.stdout.write([
    `${RIIC_MCP_SERVER_NAME}-http v${RIIC_MCP_SERVER_VERSION} — RIIC-Web Remote Streamable HTTP MCP Server`,
    "",
    "环境变量：",
    "  RIIC_API_BASE_URL            必填，RIIC-Web 服务地址",
    "  RIIC_MCP_HOST                可选，监听地址（默认 0.0.0.0）",
    "  RIIC_MCP_PORT                可选，监听端口（默认 3100）",
    "  RIIC_MCP_PATH                可选，MCP 路由路径（默认 /mcp）",
    "  RIIC_GATEWAY_SHARED_SECRET   可选，>=16 位共享秘钥，与 Web 端 API_GATEWAY_SHARED_SECRET 一致用于透传真实 IP",
    "  RIIC_TRUST_PROXY             可选，位于反代后方时设为 1",
    "  RIIC_TRUST_PROXY_HEADER      可选，信任的代理头：x-forwarded-for（默认）| x-real-ip | cf-connecting-ip",
    "  RIIC_TRUST_PROXY_HOPS        可选，x-forwarded-for 模式下的受信任反代跳数（默认 1，从右侧取值）",
    "  RIIC_MCP_MAX_BODY_BYTES      可选，单次 POST 请求体字节上限（默认 1048576）",
    "  RIIC_MCP_ALLOWED_ORIGINS     可选，逗号分隔的允许跨域 Origin 列表",
    "  RIIC_LOG_LEVEL               可选，debug | info | warn | error（默认 info）",
    "",
    "命令行参数：",
    "  --base-url <url>  --host <host>  --port <port>  --path <path>  --trust-proxy  --log-level <lvl>",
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
    config = parseHttpConfig(process.env, args);
  } catch (error) {
    process.stderr.write(`${error instanceof ConfigError ? error.message : String(error)}\n`);
    process.exit(1);
  }

  const logger = new StructuredLogger({
    level: config.logLevel,
    sink: { write: (line) => { process.stdout.write(`${line}\n`); } },
    baseFields: { service: `${RIIC_MCP_SERVER_NAME}-http`, version: RIIC_MCP_SERVER_VERSION },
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
    gatewaySharedSecret: config.gatewaySharedSecret,
    toolsCacheTtlMs: config.toolsCacheTtlMs,
    readTimeoutMs: config.readTimeoutMs,
    invokeTimeoutMs: config.invokeTimeoutMs,
  });

  const running = await startHttpTransport({
    config,
    client,
    governance,
  });

  process.on("unhandledRejection", (reason) => {
    logger.error("mcp_http_unhandled_rejection", {
      errorMessage: reason instanceof Error ? reason.message : String(reason),
    });
  });

  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info("mcp_http_shutdown_signal", { signal });
    void running.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  process.stderr.write(`[riic-mcp-http] Fatal startup error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
