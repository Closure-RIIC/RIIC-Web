import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as NodeHttpServer, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { RiicWebClient } from "../adapters/riic-web-client.ts";
import type { HttpConfig, TrustProxyHeader } from "../config/env.ts";
import {
  extractBearerFromHeader,
  GovernanceAuthError,
  validateApiKeyOrThrow,
} from "../governance/auth.ts";
import type { GovernancePipeline } from "../governance/pipeline.ts";
import { createRiicMcpServer, RIIC_MCP_SERVER_NAME, RIIC_MCP_SERVER_VERSION } from "../protocol/mcp-server.ts";

const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_HEADERS_COUNT = 64;

export interface StartHttpTransportOptions {
  config: HttpConfig;
  client: RiicWebClient;
  governance: GovernancePipeline;
}

export interface RunningHttpServer {
  server: NodeHttpServer;
  host: string;
  port: number;
  mcpUrl: string;
  healthUrl: string;
  close(): Promise<void>;
}

function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let candidate = raw.trim();
  if (!candidate) return null;
  if (candidate.startsWith("::ffff:")) {
    candidate = candidate.slice("::ffff:".length);
  }
  return isIP(candidate) !== 0 ? candidate : null;
}

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function hasValidGatewaySecret(req: IncomingMessage, configuredSecret: string | null): boolean {
  if (!configuredSecret) return false;
  const raw = req.headers["x-riic-gateway-secret"];
  const provided = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!provided) return false;
  return timingSafeEqual(sha256Buffer(provided), sha256Buffer(configuredSecret));
}

function extractRequestPathname(rawUrl: string | undefined): string | null {
  try {
    // Parse against a fixed dummy origin so malformed Host headers can never throw.
    const parsedUrl = new URL(rawUrl ?? "/", "http://localhost");
    return parsedUrl.pathname.replace(/\/+$/, "") || "/";
  } catch {
    return null;
  }
}

function firstHeaderString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function extractClientIp(
  req: IncomingMessage,
  trustProxy: boolean,
  trustProxyHops = 1,
  trustProxyHeader: TrustProxyHeader = "x-forwarded-for",
): string | null {
  if (trustProxy) {
    // Only trust the single explicitly configured reverse-proxy header to prevent
    // clients from spoofing non-stripped vendor headers (e.g. CF-Connecting-IP behind Nginx).
    if (trustProxyHeader === "cf-connecting-ip") {
      const cfIp = normalizeIp(firstHeaderString(req.headers["cf-connecting-ip"]));
      if (cfIp) return cfIp;
    } else if (trustProxyHeader === "x-real-ip") {
      const realIp = normalizeIp(firstHeaderString(req.headers["x-real-ip"]));
      if (realIp) return realIp;
    } else {
      const rawXff = req.headers["x-forwarded-for"];
      const joinedXff = Array.isArray(rawXff) ? rawXff.join(",") : rawXff;
      if (joinedXff) {
        const validIps = joinedXff
          .split(",")
          .map((part) => normalizeIp(part))
          .filter((ip): ip is string => ip !== null);
        if (validIps.length > 0) {
          const hops = Math.max(1, Math.floor(trustProxyHops));
          const idx = Math.max(0, validIps.length - hops);
          return validIps[idx] ?? null;
        }
      }
    }
  }
  return normalizeIp(req.socket.remoteAddress);
}

class RequestBodyError extends Error {
  readonly status: number;
  readonly rpcCode: number;

  constructor(status: number, rpcCode: number, message: string) {
    super(message);
    this.name = "RequestBodyError";
    this.status = status;
    this.rpcCode = rpcCode;
  }
}

async function readJsonBodyWithLimit(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declaredRaw = firstHeaderString(req.headers["content-length"]);
  if (declaredRaw !== undefined) {
    const declared = Number(declaredRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.pause();
      throw new RequestBodyError(413, -32600, `Request body too large (limit ${maxBytes} bytes).`);
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      if (err) reject(err);
      else resolve();
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        req.pause();
        finish(new RequestBodyError(413, -32600, `Request body too large (limit ${maxBytes} bytes).`));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish();
    const onError = (err: Error) => finish(err);
    const onAborted = () => finish(new RequestBodyError(400, -32700, "Client aborted request before body completed."));

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });

  if (totalBytes === 0) {
    throw new RequestBodyError(400, -32700, "Parse error: empty request body.");
  }
  const text = Buffer.concat(chunks, totalBytes).toString("utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RequestBodyError(400, -32700, "Parse error: invalid JSON body.");
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins: readonly string[],
): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (allowedOrigins.length === 0) return false;
  if (!allowedOrigins.includes(origin)) return false;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Accept, Mcp-Session-Id, Last-Event-ID");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
  return true;
}

/**
 * Independent remote Streamable HTTP transport module.
 * Stateless per-request isolation: each request brings its own Bearer API key
 * and client IP; no user session or balance state is shared across callers.
 */
export async function startHttpTransport(
  options: StartHttpTransportOptions,
): Promise<RunningHttpServer> {
  const { config, client, governance } = options;
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const trustProxyHops = config.trustProxyHops ?? 1;
  const trustProxyHeader = config.trustProxyHeader ?? "x-forwarded-for";
  const activeRequests = new Set<Promise<void>>();

  const server = createServer((req, res) => {
    const task = (async () => {
      try {
        const pathname = extractRequestPathname(req.url);
        if (!pathname) {
          sendJson(res, 400, {
            error: {
              code: "RIIC_MCP_BAD_REQUEST",
              message: "请求路径格式无效。",
            },
          });
          return;
        }

        if (pathname === "/healthz" && req.method === "GET") {
          const includeMetrics = hasValidGatewaySecret(req, config.gatewaySharedSecret);
          sendJson(res, 200, {
            ok: true,
            service: `${RIIC_MCP_SERVER_NAME}-http`,
            version: RIIC_MCP_SERVER_VERSION,
            uptimeSeconds: governance.metrics.uptimeSeconds(),
            circuit: governance.circuitBreaker.getState(),
            ...(includeMetrics ? { metrics: governance.metrics.snapshot() } : {}),
          });
          return;
        }

        if (pathname !== config.mcpPath) {
          sendJson(res, 404, {
            error: {
              code: "RIIC_MCP_NOT_FOUND",
              message: `未知路径：${pathname}。请使用 ${config.mcpPath}（MCP）或 /healthz。`,
            },
          });
          return;
        }

        if (req.headers.origin) {
          const originAllowed = applyCorsHeaders(req, res, config.allowedOrigins);
          if (!originAllowed) {
            sendJson(res, 403, {
              error: {
                code: "RIIC_MCP_ORIGIN_FORBIDDEN",
                message: "当前 Origin 未被允许访问此远程 MCP 服务。",
              },
            });
            return;
          }
        }

        if (req.method === "OPTIONS") {
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.method !== "POST") {
          sendJson(
            res,
            405,
            {
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: "Method not allowed. Stateless Streamable HTTP MCP accepts POST requests.",
              },
              id: null,
            },
            { Allow: "POST, OPTIONS" },
          );
          return;
        }

        const clientIp = extractClientIp(req, config.trustProxy, trustProxyHops, trustProxyHeader);

        let apiKey: string;
        try {
          apiKey = validateApiKeyOrThrow(extractBearerFromHeader(req.headers.authorization));
        } catch (error) {
          const code = error instanceof GovernanceAuthError ? error.code : "RIIC_MCP_AUTH_INVALID";
          const message = error instanceof Error ? error.message : "Unauthorized";
          governance.logger.warn("mcp_http_auth_rejected", {
            transport: "http",
            code,
            clientIp,
          });
          sendJson(
            res,
            401,
            {
              jsonrpc: "2.0",
              error: { code: -32001, message: `[${code}] ${message}` },
              id: null,
            },
            { "WWW-Authenticate": 'Bearer realm="riic-mcp"' },
          );
          return;
        }

        let parsedBody: unknown;
        try {
          parsedBody = await readJsonBodyWithLimit(req, maxBodyBytes);
        } catch (error) {
          if (error instanceof RequestBodyError) {
            sendJson(
              res,
              error.status,
              {
                jsonrpc: "2.0",
                error: { code: error.rpcCode, message: error.message },
                id: null,
              },
              error.status === 413 ? { Connection: "close" } : undefined,
            );
            return;
          }
          throw error;
        }

        const mcpServer = createRiicMcpServer({
          client,
          governance,
          caller: {
            transport: "http",
            apiKey,
            clientIp,
          },
        });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });

        const cleanup = () => {
          void transport.close().catch(() => undefined);
          void mcpServer.close().catch(() => undefined);
        };
        res.on("close", cleanup);

        try {
          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
        } catch (error) {
          governance.logger.error("mcp_http_request_error", {
            transport: "http",
            errorMessage: error instanceof Error ? error.message : String(error),
          });
          sendJson(res, 500, {
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal MCP HTTP transport error" },
            id: null,
          });
          cleanup();
        }
      } catch (error) {
        governance.logger.error("mcp_http_unhandled_request_error", {
          transport: "http",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal MCP HTTP transport error" },
          id: null,
        });
      }
    })();

    const tracked = task
      .catch(() => undefined)
      .finally(() => { activeRequests.delete(tracked); });
    activeRequests.add(tracked);
  });

  server.headersTimeout = DEFAULT_HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  server.requestTimeout = Math.max(30_000, config.invokeTimeoutMs + 15_000);
  server.maxHeadersCount = DEFAULT_MAX_HEADERS_COUNT;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : config.port;
  const displayHost = config.host === "0.0.0.0" ? "127.0.0.1" : config.host;
  const mcpUrl = `http://${displayHost}:${actualPort}${config.mcpPath}`;
  const healthUrl = `http://${displayHost}:${actualPort}/healthz`;

  governance.logger.info("mcp_http_started", {
    transport: "http",
    host: config.host,
    port: actualPort,
    mcpPath: config.mcpPath,
    gatewaySecretEnabled: Boolean(config.gatewaySharedSecret),
    trustProxy: config.trustProxy,
    trustProxyHeader,
    trustProxyHops,
    maxBodyBytes,
  });

  return {
    server,
    host: config.host,
    port: actualPort,
    mcpUrl,
    healthUrl,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await Promise.allSettled(activeRequests);
      governance.logger.info("mcp_http_stopped", { transport: "http" });
    },
  };
}
