import "@tanstack/react-start/server-only";

import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

const MIN_GATEWAY_SECRET_LENGTH = 16;

export const MCP_GATEWAY_SECRET_HEADER = "x-riic-gateway-secret";
export const MCP_GATEWAY_CLIENT_IP_HEADER = "x-riic-client-ip";

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function normalizeIpCandidate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let candidate = raw.trim();
  if (!candidate) return null;
  if (candidate.startsWith("::ffff:")) {
    candidate = candidate.slice("::ffff:".length);
  }
  return isIP(candidate) !== 0 ? candidate : null;
}

function parseTrustedProxyHops(raw: string | undefined): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return 1;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 10 ? parsed : 1;
}

export type McpTrustProxyHeader = "x-forwarded-for" | "x-real-ip" | "cf-connecting-ip";

function parseTrustedProxyHeader(env: Record<string, string | undefined>): McpTrustProxyHeader {
  const raw = (env.MCP_TRUST_PROXY_HEADER ?? env.BETA_TRUST_PROXY_HEADER ?? "x-forwarded-for").trim().toLowerCase();
  if (raw === "cf-connecting-ip" || raw === "x-real-ip" || raw === "x-forwarded-for") {
    return raw;
  }
  return "x-forwarded-for";
}

/**
 * Resolve end-user client IP for Open API / MCP rate limiting.
 * 1) X-RIIC-Client-IP is honored ONLY when API_GATEWAY_SHARED_SECRET (or legacy MCP_GATEWAY_SHARED_SECRET)
 *    is configured (>= 16 chars), matches X-RIIC-Gateway-Secret in constant time, and is a valid IP.
 * 2) When BETA_TRUST_PROXY_HEADERS === "1", reads ONLY the single explicitly configured proxy header
 *    (MCP_TRUST_PROXY_HEADER / BETA_TRUST_PROXY_HEADER: "x-forwarded-for" [default] | "x-real-ip" | "cf-connecting-ip").
 *    Default "x-forwarded-for" parses from the RIGHT using BETA_TRUST_PROXY_HOPS (default 1) and ignores
 *    unstripped vendor headers such as spoofed CF-Connecting-IP behind Nginx/ALB.
 * 3) Otherwise returns "direct".
 */
export function resolveMcpClientIp(
  request: Request | Headers,
  env: Record<string, string | undefined> = process.env,
): string {
  const headers = request instanceof Headers ? request : request.headers;
  const configuredSecret = env.API_GATEWAY_SHARED_SECRET?.trim() || env.MCP_GATEWAY_SHARED_SECRET?.trim();
  if (configuredSecret && configuredSecret.length >= MIN_GATEWAY_SECRET_LENGTH) {
    const providedSecret = headers.get(MCP_GATEWAY_SECRET_HEADER)?.trim();
    const forwardedIp = normalizeIpCandidate(headers.get(MCP_GATEWAY_CLIENT_IP_HEADER));
    if (
      providedSecret
      && forwardedIp
      && timingSafeEqual(sha256Buffer(providedSecret), sha256Buffer(configuredSecret))
    ) {
      return forwardedIp;
    }
  }
  if (env.BETA_TRUST_PROXY_HEADERS === "1") {
    const headerMode = parseTrustedProxyHeader(env);
    if (headerMode === "cf-connecting-ip") {
      return normalizeIpCandidate(headers.get("cf-connecting-ip")) ?? "unknown";
    }
    if (headerMode === "x-real-ip") {
      return normalizeIpCandidate(headers.get("x-real-ip")) ?? "unknown";
    }
    const rawXff = headers.get("x-forwarded-for");
    if (rawXff) {
      const validIps = rawXff
        .split(",")
        .map((part) => normalizeIpCandidate(part))
        .filter((ip): ip is string => ip !== null);
      if (validIps.length > 0) {
        const hops = parseTrustedProxyHops(env.BETA_TRUST_PROXY_HOPS);
        return validIps[Math.max(0, validIps.length - hops)] ?? "unknown";
      }
    }
    return "unknown";
  }
  return "direct";
}

/**
 * Returns a verifiable client IP (IPv4/IPv6) or null when the caller's IP cannot be distinguished
 * (e.g. direct requests without BETA_TRUST_PROXY_HEADERS=1 or trusted gateway forwarding).
 */
export function resolveVerifiedMcpClientIp(
  request: Request | Headers,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const resolved = resolveMcpClientIp(request, env);
  return isIP(resolved) !== 0 ? resolved : null;
}
