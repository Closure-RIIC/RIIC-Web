export const RIIC_API_KEY_PREFIX = "riic_api_";
export const RIIC_API_KEY_PATTERN = /^riic_api_[0-9a-f]{64}$/;

export class GovernanceAuthError extends Error {
  readonly status = 401;
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "GovernanceAuthError";
    this.code = code;
  }
}

export function isValidRiicApiKey(value: unknown): value is string {
  return typeof value === "string" && RIIC_API_KEY_PATTERN.test(value);
}

export function maskApiKeyPrefix(apiKey: string | null | undefined): string {
  if (!apiKey) return "none";
  if (apiKey.startsWith(RIIC_API_KEY_PREFIX)) {
    return `${apiKey.slice(0, RIIC_API_KEY_PREFIX.length + 8)}...`;
  }
  return "invalid_format";
}

export function extractBearerFromHeader(authorizationHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (!raw) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match?.[1] ?? null;
}

export function validateApiKeyOrThrow(apiKey: string | null | undefined): string {
  const trimmed = apiKey?.trim();
  if (!trimmed) {
    throw new GovernanceAuthError(
      "RIIC_MCP_AUTH_MISSING",
      "缺少 API Key，请在 Authorization 请求头提供 Bearer riic_api_... 或配置 RIIC_API_KEY。",
    );
  }
  if (!isValidRiicApiKey(trimmed)) {
    throw new GovernanceAuthError(
      "RIIC_MCP_AUTH_INVALID_FORMAT",
      "API Key 格式无效，必须为 riic_api_ 开头加 64 位十六进制字符。",
    );
  }
  return trimmed;
}
