import { createHash } from "node:crypto";
import { isIP } from "node:net";
import {
  RiicUpstreamError,
  type RiicAccountResponse,
  type RiicCallContext,
  type RiicErrorEnvelope,
  type RiicInvokeResponse,
  type RiicSuccessEnvelope,
  type RiicToolsResponse,
} from "./riic-web-types.ts";

export const RIIC_GATEWAY_SECRET_HEADER = "X-RIIC-Gateway-Secret";
export const RIIC_GATEWAY_CLIENT_IP_HEADER = "X-RIIC-Client-IP";
const MAX_TOOL_CACHE_ENTRIES = 1_000;
const MAX_KNOWN_TOOL_NAMES = 64;

export interface RiicWebClientOptions {
  baseUrl: string;
  gatewaySharedSecret?: string | null;
  toolsCacheTtlMs?: number;
  readTimeoutMs?: number;
  invokeTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  userAgent?: string;
}

type ToolsCacheEntry = {
  value: RiicToolsResponse;
  expiresAt: number;
};

function hashKeyForCache(apiKey: string): string {
  return createHash("sha256").update(apiKey, "utf8").digest("hex");
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
  }
  return undefined;
}

/**
 * Integration adapter for RIIC-Web Open API (/api/v1/*).
 * Isolates all HTTP transport details, per-key tool catalog caching,
 * trusted gateway IP forwarding, timeouts, and error envelope decoding.
 */
export class RiicWebClient {
  private readonly baseUrl: string;
  private readonly gatewaySharedSecret: string | null;
  private readonly toolsCacheTtlMs: number;
  private readonly readTimeoutMs: number;
  private readonly invokeTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;
  private readonly toolsCache = new Map<string, ToolsCacheEntry>();
  private readonly knownToolNames = new Set<string>();

  constructor(options: RiicWebClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.gatewaySharedSecret = options.gatewaySharedSecret?.trim() || null;
    this.toolsCacheTtlMs = options.toolsCacheTtlMs ?? 10_000;
    this.readTimeoutMs = options.readTimeoutMs ?? 15_000;
    this.invokeTimeoutMs = options.invokeTimeoutMs ?? 195_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.userAgent = options.userAgent ?? "riic-mcp/0.1.0";
  }

  isKnownToolName(toolName: string): boolean {
    return this.knownToolNames.has(toolName);
  }

  private rememberToolName(toolName: string): void {
    if (this.knownToolNames.has(toolName)) return;
    if (this.knownToolNames.size >= MAX_KNOWN_TOOL_NAMES) return;
    this.knownToolNames.add(toolName);
  }

  invalidateToolsCache(apiKey?: string): void {
    if (apiKey) {
      this.toolsCache.delete(hashKeyForCache(apiKey));
      return;
    }
    this.toolsCache.clear();
  }

  async getAccount(ctx: RiicCallContext): Promise<RiicAccountResponse> {
    return this.requestJson<RiicAccountResponse>({
      method: "GET",
      path: "/api/v1/account",
      ctx,
      timeoutMs: this.readTimeoutMs,
    });
  }

  async listTools(
    ctx: RiicCallContext,
    options: { bypassCache?: boolean } = {},
  ): Promise<RiicToolsResponse> {
    const cacheKey = hashKeyForCache(ctx.apiKey);
    const now = Date.now();
    if (!options.bypassCache && this.toolsCacheTtlMs > 0) {
      const cached = this.toolsCache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        return cached.value;
      }
    }

    const fresh = await this.requestJson<RiicToolsResponse>({
      method: "GET",
      path: "/api/v1/tools",
      ctx,
      timeoutMs: this.readTimeoutMs,
    });
    for (const tool of fresh.tools) {
      if (tool?.name) this.rememberToolName(tool.name);
    }

    if (this.toolsCacheTtlMs > 0) {
      if (this.toolsCache.size >= MAX_TOOL_CACHE_ENTRIES) {
        const oldestKey = this.toolsCache.keys().next().value;
        if (oldestKey !== undefined) this.toolsCache.delete(oldestKey);
      }
      this.toolsCache.set(cacheKey, {
        value: fresh,
        expiresAt: Date.now() + this.toolsCacheTtlMs,
      });
    }
    return fresh;
  }

  async invokeTool(
    ctx: RiicCallContext,
    toolName: string,
    args: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<RiicInvokeResponse> {
    try {
      const response = await this.requestJson<RiicInvokeResponse>({
        method: "POST",
        path: `/api/v1/tools/${encodeURIComponent(toolName)}/invoke`,
        ctx,
        timeoutMs: this.invokeTimeoutMs,
        body: { arguments: args },
        extraHeaders: {
          "Idempotency-Key": idempotencyKey,
        },
      });
      this.rememberToolName(toolName);
      return response;
    } catch (error) {
      if (
        error instanceof RiicUpstreamError
        && (error.status === 404 || error.status === 402 || error.code === "AIC-AUTH-2007")
      ) {
        this.invalidateToolsCache(ctx.apiKey);
      }
      throw error;
    }
  }

  private buildHeaders(
    ctx: RiicCallContext,
    extraHeaders?: Record<string, string>,
    hasBody = false,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${ctx.apiKey}`,
      "User-Agent": this.userAgent,
      "X-Request-Id": ctx.requestId,
    };
    if (hasBody) {
      headers["Content-Type"] = "application/json";
    }
    if (this.gatewaySharedSecret && ctx.clientIp && isIP(ctx.clientIp) !== 0) {
      headers[RIIC_GATEWAY_SECRET_HEADER] = this.gatewaySharedSecret;
      headers[RIIC_GATEWAY_CLIENT_IP_HEADER] = ctx.clientIp;
    }
    if (extraHeaders) {
      Object.assign(headers, extraHeaders);
    }
    return headers;
  }

  private async requestJson<T>(input: {
    method: "GET" | "POST";
    path: string;
    ctx: RiicCallContext;
    timeoutMs: number;
    body?: unknown;
    extraHeaders?: Record<string, string>;
  }): Promise<T> {
    const url = `${this.baseUrl}${input.path}`;
    const hasBody = input.body !== undefined;
    const headers = this.buildHeaders(input.ctx, input.extraHeaders, hasBody);

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: input.method,
        headers,
        body: hasBody ? JSON.stringify(input.body) : undefined,
        signal: AbortSignal.timeout(input.timeoutMs),
      });
    } catch (error) {
      const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new RiicUpstreamError({
        status: isTimeout ? 504 : 503,
        code: isTimeout ? "RIIC_MCP_UPSTREAM_TIMEOUT" : "RIIC_MCP_UPSTREAM_UNREACHABLE",
        message: isTimeout
          ? `请求 RIIC-Web 超时（>${Math.round(input.timeoutMs / 1000)} 秒），请稍后重试。`
          : "无法连接到 RIIC-Web 服务，请检查网络或服务地址配置。",
        retryable: true,
        isNetworkFailure: true,
        requestId: input.ctx.requestId,
        cause: error,
      });
    }

    const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
    const responseRequestId = response.headers.get("x-request-id") ?? input.ctx.requestId;

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new RiicUpstreamError({
        status: response.status >= 400 ? response.status : 502,
        code: "RIIC_MCP_BAD_UPSTREAM_RESPONSE",
        message: `RIIC-Web 返回了非 JSON 响应（HTTP ${response.status}）。`,
        retryable: response.status >= 500,
        retryAfter,
        requestId: responseRequestId,
        isNetworkFailure: response.status >= 502 && response.status <= 504,
        cause: error,
      });
    }

    if (response.ok && payload && typeof payload === "object" && (payload as RiicSuccessEnvelope<T>).success === true) {
      return (payload as RiicSuccessEnvelope<T>).data;
    }

    const errEnvelope = payload as Partial<RiicErrorEnvelope> | null;
    const code = errEnvelope?.error?.code ?? `HTTP_${response.status}`;
    const message = errEnvelope?.error?.message ?? `RIIC-Web 请求失败（HTTP ${response.status}）。`;
    throw new RiicUpstreamError({
      status: response.status,
      code,
      message,
      retryable: errEnvelope?.error?.retryable ?? (response.status === 429 || response.status >= 500),
      retryAfter,
      fieldErrors: errEnvelope?.error?.fieldErrors,
      requestId: errEnvelope?.requestId ?? responseRequestId,
      isNetworkFailure: false,
    });
  }
}
