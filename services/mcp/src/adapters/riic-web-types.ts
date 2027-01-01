export interface RiicApiFieldError {
  path: string;
  code: string;
  message: string;
}

export interface RiicSuccessEnvelope<T> {
  success: true;
  data: T;
  requestId: string;
}

export interface RiicErrorEnvelope {
  success: false;
  error: {
    code: string;
    message: string;
    retryable?: boolean;
    fieldErrors?: RiicApiFieldError[];
  };
  requestId?: string;
}

export interface RiicToolDescriptor {
  name: string;
  title: string;
  titleEn: string;
  description: string;
  category: "readonly" | "analysis" | "compute";
  inputSchema: Record<string, unknown>;
  pricing: {
    points: number;
    currency: "points";
  };
  limits: {
    maxConcurrentPerUser: number;
    rateLimitCount: number;
    rateLimitWindowSeconds: number;
  };
  annotations: {
    readOnlyHint: boolean;
    idempotentHint: boolean;
    supportsCustomOperbox: boolean;
  };
}

export interface RiicToolsResponse {
  version: string;
  pointValueRmb: number;
  tools: RiicToolDescriptor[];
}

export interface RiicAccountResponse {
  key: {
    id: string;
    name: string;
    keyPrefix: string;
    scopes: string[];
    expiresAt: string | null;
  };
  wallet: {
    paidPoints: number;
    monthlyPoints: number;
    monthlyExpiresAt: string | null;
    totalPoints: number;
    reservedPoints: number;
  };
  rateLimitTier: "paid" | "free_trial";
  endpoints: Record<string, {
    enabled: boolean;
    maxConcurrentPerUser: number;
    rateLimitCount: number;
    rateLimitWindowSeconds: number;
  }>;
  tools: Record<string, {
    enabled: boolean;
    points: number;
    maxConcurrentPerUser: number;
    rateLimitCount: number;
    rateLimitWindowSeconds: number;
  }>;
  zeroBalanceFreeCap?: {
    perMin: number;
    perHour: number;
  };
  capabilities: {
    sklandLiveSync: boolean;
    cloudMaaBox: boolean;
  };
}

export interface RiicInvokeResponse {
  tool: string;
  result: Record<string, unknown>;
  billing: {
    chargedPoints: number;
    usageId: string | null;
    remainingPoints: number;
  };
}

export interface RiicCallContext {
  apiKey: string;
  requestId: string;
  clientIp?: string | null;
}

export class RiicUpstreamError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfter?: number;
  readonly fieldErrors?: RiicApiFieldError[];
  readonly requestId?: string;
  readonly isNetworkFailure: boolean;

  constructor(options: {
    status: number;
    code: string;
    message: string;
    retryable?: boolean;
    retryAfter?: number;
    fieldErrors?: RiicApiFieldError[];
    requestId?: string;
    isNetworkFailure?: boolean;
    cause?: unknown;
  }) {
    super(options.message, { cause: options.cause });
    this.name = "RiicUpstreamError";
    this.status = options.status;
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.retryAfter = options.retryAfter;
    this.fieldErrors = options.fieldErrors;
    this.requestId = options.requestId;
    this.isNetworkFailure = options.isNetworkFailure ?? false;
  }

  /**
   * True ONLY when RIIC-Web itself is unreachable, timed out at fetch layer, or returned
   * a non-JSON reverse-proxy 502/503/504 outage page (isNetworkFailure === true).
   * Valid RIIC-Web JSON envelopes (including single-tool 502/503/504 like solve_schedule timeout)
   * prove RIIC-Web is reachable and must NEVER trip the shared cross-tenant circuit breaker.
   */
  isTransientUpstreamOutage(): boolean {
    return this.isNetworkFailure;
  }
}
