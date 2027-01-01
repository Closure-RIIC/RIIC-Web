import { z } from "zod";
import { isValidRiicApiKey } from "../governance/auth.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type TrustProxyHeader = "x-forwarded-for" | "x-real-ip" | "cf-connecting-ip";

export interface CommonConfig {
  apiBaseUrl: string;
  logLevel: LogLevel;
  toolsCacheTtlMs: number;
  readTimeoutMs: number;
  invokeTimeoutMs: number;
  circuitFailureThreshold: number;
  circuitCooldownMs: number;
}

export interface StdioConfig extends CommonConfig {
  transport: "stdio";
  apiKey: string;
}

export interface HttpConfig extends CommonConfig {
  transport: "http";
  host: string;
  port: number;
  mcpPath: string;
  gatewaySharedSecret: string | null;
  trustProxy: boolean;
  trustProxyHeader: TrustProxyHeader;
  trustProxyHops: number;
  maxBodyBytes: number;
  allowedOrigins: string[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const logLevelSchema = z.enum(["debug", "info", "warn", "error"]);
const trustProxyHeaderSchema = z.enum(["x-forwarded-for", "x-real-ip", "cf-connecting-ip"]);

function parseArgMap(argv: readonly string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg || !arg.startsWith("--")) continue;
    const eqIndex = arg.indexOf("=");
    if (eqIndex > 2) {
      flags[arg.slice(2, eqIndex)] = arg.slice(eqIndex + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = "true";
    }
  }
  return flags;
}

function normalizeBaseUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    throw new ConfigError("缺少 RIIC_API_BASE_URL（可通过环境变量或 --base-url 指定，例如 https://your-domain.com 或 http://127.0.0.1:5175）。");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ConfigError(`RIIC_API_BASE_URL 格式无效：${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`RIIC_API_BASE_URL 必须使用 http 或 https 协议：${trimmed}`);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

function parseIntEnv(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new ConfigError(`${label} 必须是 ${min}–${max} 的整数，当前值：${raw}`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(`${label} 必须在 ${min}–${max} 范围内，当前值：${raw}`);
  }
  return value;
}

function parseCommonConfig(
  env: Record<string, string | undefined>,
  flags: Record<string, string>,
): CommonConfig {
  const apiBaseUrl = normalizeBaseUrl(flags["base-url"] ?? env.RIIC_API_BASE_URL);
  const rawLogLevel = (flags["log-level"] ?? env.RIIC_LOG_LEVEL ?? "info").trim().toLowerCase();
  const parsedLogLevel = logLevelSchema.safeParse(rawLogLevel);
  if (!parsedLogLevel.success) {
    throw new ConfigError(`RIIC_LOG_LEVEL 必须是 debug / info / warn / error，当前值：${rawLogLevel}`);
  }
  return {
    apiBaseUrl,
    logLevel: parsedLogLevel.data,
    toolsCacheTtlMs: parseIntEnv(env.RIIC_TOOLS_CACHE_TTL_MS, 10_000, 0, 300_000, "RIIC_TOOLS_CACHE_TTL_MS"),
    readTimeoutMs: parseIntEnv(env.RIIC_READ_TIMEOUT_MS, 15_000, 1_000, 120_000, "RIIC_READ_TIMEOUT_MS"),
    invokeTimeoutMs: parseIntEnv(env.RIIC_INVOKE_TIMEOUT_MS, 195_000, 5_000, 300_000, "RIIC_INVOKE_TIMEOUT_MS"),
    circuitFailureThreshold: parseIntEnv(env.RIIC_CIRCUIT_FAILURE_THRESHOLD, 5, 1, 50, "RIIC_CIRCUIT_FAILURE_THRESHOLD"),
    circuitCooldownMs: parseIntEnv(env.RIIC_CIRCUIT_COOLDOWN_MS, 15_000, 1_000, 120_000, "RIIC_CIRCUIT_COOLDOWN_MS"),
  };
}

export function parseStdioConfig(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = process.argv.slice(2),
): StdioConfig {
  const flags = parseArgMap(argv);
  const common = parseCommonConfig(env, flags);
  const apiKey = (flags["api-key"] ?? env.RIIC_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new ConfigError("本地 stdio 模式缺少 RIIC_API_KEY，请在网站 /api-keys 页面创建密钥后通过环境变量传入。");
  }
  if (!isValidRiicApiKey(apiKey)) {
    throw new ConfigError("RIIC_API_KEY 格式无效，必须为 riic_api_ 开头加 64 位十六进制字符。");
  }
  return {
    ...common,
    transport: "stdio",
    apiKey,
  };
}

export function parseHttpConfig(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = process.argv.slice(2),
): HttpConfig {
  const flags = parseArgMap(argv);
  const common = parseCommonConfig(env, flags);
  const host = (flags.host ?? env.RIIC_MCP_HOST ?? "0.0.0.0").trim() || "0.0.0.0";
  const port = parseIntEnv(flags.port ?? env.RIIC_MCP_PORT, 3100, 0, 65535, "RIIC_MCP_PORT");
  const rawPath = (flags.path ?? env.RIIC_MCP_PATH ?? "/mcp").trim() || "/mcp";
  const mcpPath = rawPath.startsWith("/") ? rawPath.replace(/\/+$/, "") || "/mcp" : `/${rawPath}`;

  const rawSecret = (env.RIIC_GATEWAY_SHARED_SECRET ?? "").trim();
  if (rawSecret && rawSecret.length < 16) {
    throw new ConfigError("RIIC_GATEWAY_SHARED_SECRET 长度至少需要 16 位字符（或留空不启用网关 IP 透传）。");
  }

  const rawTrustProxy = (flags["trust-proxy"] ?? env.RIIC_TRUST_PROXY ?? "0").trim().toLowerCase();
  const trustProxy = rawTrustProxy === "1" || rawTrustProxy === "true";
  const rawTrustProxyHeader = (
    flags["trust-proxy-header"] ?? env.RIIC_TRUST_PROXY_HEADER ?? "x-forwarded-for"
  ).trim().toLowerCase();
  const parsedTrustProxyHeader = trustProxyHeaderSchema.safeParse(rawTrustProxyHeader);
  if (!parsedTrustProxyHeader.success) {
    throw new ConfigError(
      `RIIC_TRUST_PROXY_HEADER 必须是 x-forwarded-for / x-real-ip / cf-connecting-ip，当前值：${rawTrustProxyHeader}`,
    );
  }
  const trustProxyHops = parseIntEnv(
    flags["trust-proxy-hops"] ?? env.RIIC_TRUST_PROXY_HOPS,
    1,
    1,
    10,
    "RIIC_TRUST_PROXY_HOPS",
  );
  const maxBodyBytes = parseIntEnv(
    flags["max-body-bytes"] ?? env.RIIC_MCP_MAX_BODY_BYTES,
    1_048_576,
    65_536,
    4_194_304,
    "RIIC_MCP_MAX_BODY_BYTES",
  );

  const rawOrigins = (env.RIIC_MCP_ALLOWED_ORIGINS ?? "").trim();
  const allowedOrigins = rawOrigins
    ? rawOrigins
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => {
          try {
            return new URL(item).origin;
          } catch {
            throw new ConfigError(`RIIC_MCP_ALLOWED_ORIGINS 包含无效 Origin：${item}`);
          }
        })
    : [];

  return {
    ...common,
    transport: "http",
    host,
    port,
    mcpPath,
    gatewaySharedSecret: rawSecret || null,
    trustProxy,
    trustProxyHeader: parsedTrustProxyHeader.data,
    trustProxyHops,
    maxBodyBytes,
    allowedOrigins,
  };
}
