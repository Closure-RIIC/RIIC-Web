import { Decimal } from "decimal.js";
import { POINT_DECIMAL_PLACES } from "./billing-points.ts";

export type McpAccessMode = "disabled" | "admin" | "public";
export type McpToolCategory = "readonly" | "analysis" | "compute";

export const MCP_ENDPOINT_NAMES = ["account", "tools"] as const;
export type McpEndpointName = (typeof MCP_ENDPOINT_NAMES)[number];

export const MCP_METRIC_RANGES = ["1h", "24h", "7d", "30d"] as const;
export type McpMetricRange = (typeof MCP_METRIC_RANGES)[number];

export const MCP_TOOL_NAMES = [
  "resolve_operator",
  "query_skills",
  "kb_route",
  "kb_read",
  "load_agent_skill",
  "preview_solve_defaults",
  "diagnose_account",
  "calculate_recruitment",
  "calculate_mastery",
  "analyze_daily_production",
  "solve_schedule",
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export interface McpConcurrencyLimitConfig {
  maxConcurrentPerUser: number;
  maxConcurrentGlobal: number;
  rateLimitCount: number;
  rateLimitWindowSeconds: number;
}

export interface McpEndpointCatalogMeta {
  name: McpEndpointName;
  method: "GET";
  path: string;
  titleZh: string;
  titleEn: string;
  defaults: McpConcurrencyLimitConfig;
}

export const MCP_ENDPOINT_CATALOG: readonly McpEndpointCatalogMeta[] = [
  {
    name: "account",
    method: "GET",
    path: "/api/v1/account",
    titleZh: "账号与余额查询",
    titleEn: "Account & balance",
    defaults: { maxConcurrentPerUser: 10, maxConcurrentGlobal: 200, rateLimitCount: 120, rateLimitWindowSeconds: 60 },
  },
  {
    name: "tools",
    method: "GET",
    path: "/api/v1/tools",
    titleZh: "工具列表与 Schema",
    titleEn: "Tools catalog & schema",
    defaults: { maxConcurrentPerUser: 10, maxConcurrentGlobal: 200, rateLimitCount: 120, rateLimitWindowSeconds: 60 },
  },
] as const;

export const MCP_ENDPOINT_CATALOG_BY_NAME: Record<McpEndpointName, McpEndpointCatalogMeta> = Object.fromEntries(
  MCP_ENDPOINT_CATALOG.map((meta) => [meta.name, meta]),
) as Record<McpEndpointName, McpEndpointCatalogMeta>;

export interface McpToolCatalogMeta {
  name: McpToolName;
  path: string;
  category: McpToolCategory;
  defaultPoints: number;
  titleZh: string;
  titleEn: string;
  supportsCustomOperbox: boolean;
  readOnlyHint: boolean;
  idempotentHint: boolean;
  maxConcurrentLimit: number;
  defaultLimits: McpConcurrencyLimitConfig;
}

const READONLY_TOOL_DEFAULT_LIMITS: McpConcurrencyLimitConfig = {
  maxConcurrentPerUser: 10,
  maxConcurrentGlobal: 100,
  rateLimitCount: 120,
  rateLimitWindowSeconds: 60,
};

const ANALYSIS_TOOL_DEFAULT_LIMITS: McpConcurrencyLimitConfig = {
  maxConcurrentPerUser: 5,
  maxConcurrentGlobal: 50,
  rateLimitCount: 60,
  rateLimitWindowSeconds: 60,
};

const SOLVE_TOOL_DEFAULT_LIMITS: McpConcurrencyLimitConfig = {
  maxConcurrentPerUser: 1,
  maxConcurrentGlobal: 2,
  rateLimitCount: 10,
  rateLimitWindowSeconds: 600,
};

export const MCP_TOOL_CATALOG: readonly McpToolCatalogMeta[] = [
  { name: "resolve_operator", path: "/api/v1/tools/resolve_operator/invoke", category: "readonly", defaultPoints: 0, titleZh: "干员身份解析", titleEn: "Resolve operator", supportsCustomOperbox: true, readOnlyHint: true, idempotentHint: true, maxConcurrentLimit: 500, defaultLimits: READONLY_TOOL_DEFAULT_LIMITS },
  { name: "query_skills", path: "/api/v1/tools/query_skills/invoke", category: "readonly", defaultPoints: 0, titleZh: "基建技能查询", titleEn: "Query base skills", supportsCustomOperbox: false, readOnlyHint: true, idempotentHint: true, maxConcurrentLimit: 500, defaultLimits: READONLY_TOOL_DEFAULT_LIMITS },
  { name: "kb_route", path: "/api/v1/tools/kb_route/invoke", category: "readonly", defaultPoints: 0, titleZh: "知识库导诊", titleEn: "Route knowledge base", supportsCustomOperbox: false, readOnlyHint: true, idempotentHint: true, maxConcurrentLimit: 500, defaultLimits: READONLY_TOOL_DEFAULT_LIMITS },
  { name: "kb_read", path: "/api/v1/tools/kb_read/invoke", category: "readonly", defaultPoints: 0, titleZh: "知识库正文读取", titleEn: "Read knowledge doc", supportsCustomOperbox: false, readOnlyHint: true, idempotentHint: true, maxConcurrentLimit: 500, defaultLimits: READONLY_TOOL_DEFAULT_LIMITS },
  { name: "load_agent_skill", path: "/api/v1/tools/load_agent_skill/invoke", category: "readonly", defaultPoints: 0, titleZh: "加载任务指引", titleEn: "Load task guide", supportsCustomOperbox: false, readOnlyHint: true, idempotentHint: true, maxConcurrentLimit: 500, defaultLimits: READONLY_TOOL_DEFAULT_LIMITS },
  { name: "preview_solve_defaults", path: "/api/v1/tools/preview_solve_defaults/invoke", category: "readonly", defaultPoints: 0, titleZh: "排班默认配置预览", titleEn: "Preview schedule defaults", supportsCustomOperbox: false, readOnlyHint: true, idempotentHint: true, maxConcurrentLimit: 500, defaultLimits: READONLY_TOOL_DEFAULT_LIMITS },
  { name: "diagnose_account", path: "/api/v1/tools/diagnose_account/invoke", category: "readonly", defaultPoints: 0, titleZh: "账号干员池概况", titleEn: "Account roster overview", supportsCustomOperbox: false, readOnlyHint: true, idempotentHint: true, maxConcurrentLimit: 500, defaultLimits: READONLY_TOOL_DEFAULT_LIMITS },
  { name: "calculate_recruitment", path: "/api/v1/tools/calculate_recruitment/invoke", category: "analysis", defaultPoints: 0.1, titleZh: "公招词条计算", titleEn: "Recruitment calculator", supportsCustomOperbox: true, readOnlyHint: true, idempotentHint: true, maxConcurrentLimit: 200, defaultLimits: ANALYSIS_TOOL_DEFAULT_LIMITS },
  { name: "calculate_mastery", path: "/api/v1/tools/calculate_mastery/invoke", category: "analysis", defaultPoints: 0.1, titleZh: "专精训练计算", titleEn: "Mastery calculator", supportsCustomOperbox: true, readOnlyHint: true, idempotentHint: true, maxConcurrentLimit: 200, defaultLimits: ANALYSIS_TOOL_DEFAULT_LIMITS },
  { name: "analyze_daily_production", path: "/api/v1/tools/analyze_daily_production/invoke", category: "analysis", defaultPoints: 0.1, titleZh: "三日报表日产出分析", titleEn: "Daily production analysis", supportsCustomOperbox: false, readOnlyHint: true, idempotentHint: true, maxConcurrentLimit: 200, defaultLimits: ANALYSIS_TOOL_DEFAULT_LIMITS },
  { name: "solve_schedule", path: "/api/v1/tools/solve_schedule/invoke", category: "compute", defaultPoints: 1, titleZh: "基建排班求解", titleEn: "Solve base schedule", supportsCustomOperbox: true, readOnlyHint: true, idempotentHint: false, maxConcurrentLimit: 4, defaultLimits: SOLVE_TOOL_DEFAULT_LIMITS },
] as const;

export const MCP_TOOL_CATALOG_BY_NAME: Record<McpToolName, McpToolCatalogMeta> = Object.fromEntries(
  MCP_TOOL_CATALOG.map((meta) => [meta.name, meta]),
) as Record<McpToolName, McpToolCatalogMeta>;

export interface McpEndpointPolicyEntry extends McpConcurrencyLimitConfig {
  enabled: boolean;
}

export interface McpToolPolicyEntry extends McpConcurrencyLimitConfig {
  enabled: boolean;
  points: number;
}

export interface McpGlobalGuardPolicy {
  zeroBalanceFreePerMin: number;
  zeroBalanceFreePerHour: number;
  ipFallbackEnabled: boolean;
  ipFallbackPerMin: number;
}

export interface McpApiPolicy {
  schemaVersion: 2;
  accessMode: McpAccessMode;
  endpoints: Record<McpEndpointName, McpEndpointPolicyEntry>;
  tools: Record<McpToolName, McpToolPolicyEntry>;
  globalGuards: McpGlobalGuardPolicy;
}

export const DEFAULT_MCP_GLOBAL_GUARDS: McpGlobalGuardPolicy = {
  zeroBalanceFreePerMin: 20,
  zeroBalanceFreePerHour: 60,
  ipFallbackEnabled: true,
  ipFallbackPerMin: 300,
};

export const MCP_MAX_TOOL_POINTS = 1000;

export function isMcpToolName(value: unknown): value is McpToolName {
  return typeof value === "string" && Object.hasOwn(MCP_TOOL_CATALOG_BY_NAME, value);
}

export function isValidMcpPoints(value: unknown): value is number {
  return typeof value === "number"
    && Number.isFinite(value)
    && value >= 0
    && value <= MCP_MAX_TOOL_POINTS
    && new Decimal(value).decimalPlaces() <= POINT_DECIMAL_PLACES;
}

export function defaultMcpApiPolicy(env: Record<string, string | undefined> = {}): McpApiPolicy {
  const modeRaw = env.MCP_API_ACCESS_MODE?.trim();
  const accessMode: McpAccessMode = modeRaw === "public" || modeRaw === "admin" ? modeRaw : "disabled";

  const endpoints = Object.fromEntries(
    MCP_ENDPOINT_CATALOG.map((meta) => [meta.name, { enabled: true, ...meta.defaults }]),
  ) as Record<McpEndpointName, McpEndpointPolicyEntry>;

  const tools = Object.fromEntries(
    MCP_TOOL_CATALOG.map((meta) => [
      meta.name,
      { enabled: true, points: meta.defaultPoints, ...meta.defaultLimits },
    ]),
  ) as Record<McpToolName, McpToolPolicyEntry>;

  const pricingRaw = env.MCP_TOOL_PRICING_JSON?.trim();
  if (pricingRaw) {
    try {
      const parsed = JSON.parse(pricingRaw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [name, value] of Object.entries(parsed)) {
          if (isMcpToolName(name) && isValidMcpPoints(value)) {
            tools[name] = { ...tools[name], points: value };
          }
        }
      }
    } catch {
      // Ignore malformed env pricing override and fall back to defaults.
    }
  }

  return {
    schemaVersion: 2,
    accessMode,
    endpoints,
    tools,
    globalGuards: { ...DEFAULT_MCP_GLOBAL_GUARDS },
  };
}

export class McpPolicyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpPolicyValidationError";
  }
}

function intInRange(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new McpPolicyValidationError(`${label} 必须是 ${min}–${max} 的整数。`);
  }
  return value;
}

function validateConcurrencyLimits(
  raw: Record<string, unknown>,
  label: string,
  maxConcurrency: number,
): McpConcurrencyLimitConfig {
  const maxConcurrentPerUser = intInRange(raw.maxConcurrentPerUser, 1, maxConcurrency, `${label} 单账号并发上限`);
  const maxConcurrentGlobal = intInRange(raw.maxConcurrentGlobal, 1, maxConcurrency, `${label} 全站并发上限`);
  if (maxConcurrentPerUser > maxConcurrentGlobal) {
    throw new McpPolicyValidationError(`${label} 单账号并发上限不能大于全站并发上限。`);
  }
  const rateLimitCount = intInRange(raw.rateLimitCount, 1, 100_000, `${label} 频控次数`);
  const rateLimitWindowSeconds = intInRange(raw.rateLimitWindowSeconds, 1, 86_400, `${label} 频控窗口秒数`);
  return { maxConcurrentPerUser, maxConcurrentGlobal, rateLimitCount, rateLimitWindowSeconds };
}

export function validateMcpApiPolicy(input: unknown): McpApiPolicy {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new McpPolicyValidationError("API 策略格式无效。");
  }
  const raw = input as Record<string, unknown>;
  const accessMode = raw.accessMode;
  if (accessMode !== "disabled" && accessMode !== "admin" && accessMode !== "public") {
    throw new McpPolicyValidationError("访问模式必须是 disabled、admin 或 public。");
  }

  if (!raw.endpoints || typeof raw.endpoints !== "object" || Array.isArray(raw.endpoints)) {
    throw new McpPolicyValidationError("缺少基础元数据接口配置。");
  }
  const rawEndpoints = raw.endpoints as Record<string, unknown>;
  const endpoints = {} as Record<McpEndpointName, McpEndpointPolicyEntry>;
  for (const name of MCP_ENDPOINT_NAMES) {
    const entry = rawEndpoints[name];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new McpPolicyValidationError(`缺少接口 ${name} 的配置。`);
    }
    const typed = entry as Record<string, unknown>;
    if (typeof typed.enabled !== "boolean") {
      throw new McpPolicyValidationError(`接口 ${name} 的启停状态必须是布尔值。`);
    }
    const limits = validateConcurrencyLimits(typed, `接口 ${name}`, 500);
    endpoints[name] = { enabled: typed.enabled, ...limits };
  }

  if (!raw.tools || typeof raw.tools !== "object" || Array.isArray(raw.tools)) {
    throw new McpPolicyValidationError("缺少工具策略配置。");
  }
  const rawTools = raw.tools as Record<string, unknown>;
  const tools = {} as Record<McpToolName, McpToolPolicyEntry>;
  for (const name of MCP_TOOL_NAMES) {
    const meta = MCP_TOOL_CATALOG_BY_NAME[name];
    const entry = rawTools[name];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new McpPolicyValidationError(`缺少工具 ${name} 的配置。`);
    }
    const typed = entry as Record<string, unknown>;
    if (typeof typed.enabled !== "boolean") {
      throw new McpPolicyValidationError(`工具 ${name} 的启停状态必须是布尔值。`);
    }
    if (!isValidMcpPoints(typed.points)) {
      throw new McpPolicyValidationError(`工具 ${name} 的单价必须是 0–${MCP_MAX_TOOL_POINTS} 且最多 ${POINT_DECIMAL_PLACES} 位小数的数字。`);
    }
    const limits = validateConcurrencyLimits(typed, `工具 ${name}`, meta.maxConcurrentLimit);
    tools[name] = { enabled: typed.enabled, points: typed.points, ...limits };
  }

  if (!raw.globalGuards || typeof raw.globalGuards !== "object" || Array.isArray(raw.globalGuards)) {
    throw new McpPolicyValidationError("缺少全局兜底保护配置。");
  }
  const guards = raw.globalGuards as Record<string, unknown>;
  if (typeof guards.ipFallbackEnabled !== "boolean") {
    throw new McpPolicyValidationError("单 IP 兜底开关必须是布尔值。");
  }
  const globalGuards: McpGlobalGuardPolicy = {
    zeroBalanceFreePerMin: intInRange(guards.zeroBalanceFreePerMin, 1, 1_000, "零余额免费调用每分钟上限"),
    zeroBalanceFreePerHour: intInRange(guards.zeroBalanceFreePerHour, 1, 10_000, "零余额免费调用每小时上限"),
    ipFallbackEnabled: guards.ipFallbackEnabled,
    ipFallbackPerMin: intInRange(guards.ipFallbackPerMin, 10, 100_000, "单 IP 每分钟上限"),
  };
  if (globalGuards.zeroBalanceFreePerMin > globalGuards.zeroBalanceFreePerHour) {
    throw new McpPolicyValidationError("零余额免费调用每分钟上限不能大于每小时上限。");
  }

  return { schemaVersion: 2, accessMode, endpoints, tools, globalGuards };
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Merge stored v1/v2 or partial policy with defaults so upgrades stay lossless. */
export function normalizeStoredMcpPolicy(stored: unknown, env: Record<string, string | undefined> = {}): McpApiPolicy {
  const base = defaultMcpApiPolicy(env);
  const raw = asObject(stored);
  if (!raw) return base;

  const legacyLimits = asObject(raw.rateLimits);
  const rawEndpoints = asObject(raw.endpoints);
  const endpoints = { ...base.endpoints };
  for (const name of MCP_ENDPOINT_NAMES) {
    const candidate = asObject(rawEndpoints?.[name]);
    endpoints[name] = {
      ...base.endpoints[name],
      ...(legacyLimits && typeof legacyLimits.metadataPerMin === "number"
        ? { rateLimitCount: legacyLimits.metadataPerMin, rateLimitWindowSeconds: 60 }
        : {}),
      ...(candidate ?? {}),
    };
  }

  const rawTools = asObject(raw.tools);
  const tools = { ...base.tools };
  for (const name of MCP_TOOL_NAMES) {
    const meta = MCP_TOOL_CATALOG_BY_NAME[name];
    const candidate = asObject(rawTools?.[name]);
    const legacyToolPatch: Partial<McpToolPolicyEntry> = {};
    if (legacyLimits) {
      if (meta.category === "readonly" && typeof legacyLimits.readOnlyPaidPerMin === "number") {
        legacyToolPatch.rateLimitCount = legacyLimits.readOnlyPaidPerMin;
        legacyToolPatch.rateLimitWindowSeconds = 60;
      } else if (meta.category === "analysis") {
        if (typeof legacyLimits.analysisPerMin === "number") {
          legacyToolPatch.rateLimitCount = legacyLimits.analysisPerMin;
          legacyToolPatch.rateLimitWindowSeconds = 60;
        }
        if (typeof legacyLimits.analysisMaxConcurrent === "number") {
          legacyToolPatch.maxConcurrentPerUser = legacyLimits.analysisMaxConcurrent;
        }
      } else if (meta.category === "compute") {
        if (typeof legacyLimits.solveMaxConcurrentPerUser === "number") {
          legacyToolPatch.maxConcurrentPerUser = legacyLimits.solveMaxConcurrentPerUser;
        }
        if (typeof legacyLimits.solveMaxConcurrentGlobal === "number") {
          legacyToolPatch.maxConcurrentGlobal = legacyLimits.solveMaxConcurrentGlobal;
        }
        if (typeof legacyLimits.solvePer10MinPerUser === "number") {
          legacyToolPatch.rateLimitCount = legacyLimits.solvePer10MinPerUser;
          legacyToolPatch.rateLimitWindowSeconds = 600;
        }
      }
    }
    tools[name] = {
      ...base.tools[name],
      ...legacyToolPatch,
      ...(candidate ?? {}),
    };
  }

  const rawGuards = asObject(raw.globalGuards);
  const globalGuards: McpGlobalGuardPolicy = {
    ...base.globalGuards,
    ...(legacyLimits
      ? {
          ...(typeof legacyLimits.readOnlyFreePerMin === "number" ? { zeroBalanceFreePerMin: legacyLimits.readOnlyFreePerMin } : {}),
          ...(typeof legacyLimits.readOnlyFreePerHour === "number" ? { zeroBalanceFreePerHour: legacyLimits.readOnlyFreePerHour } : {}),
          ...(typeof legacyLimits.ipFallbackEnabled === "boolean" ? { ipFallbackEnabled: legacyLimits.ipFallbackEnabled } : {}),
          ...(typeof legacyLimits.ipFallbackPerMin === "number" ? { ipFallbackPerMin: legacyLimits.ipFallbackPerMin } : {}),
        }
      : {}),
    ...(rawGuards ?? {}),
  };

  try {
    return validateMcpApiPolicy({
      accessMode: raw.accessMode === "disabled" || raw.accessMode === "admin" || raw.accessMode === "public"
        ? raw.accessMode
        : base.accessMode,
      endpoints,
      tools,
      globalGuards,
    });
  } catch {
    return base;
  }
}

export function canAccessMcpApi(mode: McpAccessMode, isAdmin: boolean): boolean {
  return mode === "public" || (mode === "admin" && isAdmin);
}

export type McpMetricApiName = McpToolName | `endpoint:${McpEndpointName}`;

export function mcpEndpointMetricName(name: McpEndpointName): McpMetricApiName {
  return `endpoint:${name}`;
}

export const MCP_METRIC_API_NAMES: readonly McpMetricApiName[] = [
  ...MCP_TOOL_NAMES,
  ...MCP_ENDPOINT_NAMES.map(mcpEndpointMetricName),
];

const MCP_METRIC_API_SET = new Set<string>(MCP_METRIC_API_NAMES);

export function isMcpMetricApiName(value: unknown): value is McpMetricApiName {
  return typeof value === "string" && MCP_METRIC_API_SET.has(value);
}

export function mcpMetricGlobalLimit(policy: McpApiPolicy, apiName: McpMetricApiName): number {
  if (apiName.startsWith("endpoint:")) {
    const endpoint = apiName.slice("endpoint:".length) as McpEndpointName;
    return policy.endpoints[endpoint].maxConcurrentGlobal;
  }
  return policy.tools[apiName as McpToolName].maxConcurrentGlobal;
}

export interface McpBatchPatchInput {
  toolNames?: readonly McpToolName[];
  endpointNames?: readonly McpEndpointName[];
  enabled?: boolean;
  points?: number;
  maxConcurrentPerUser?: number;
  maxConcurrentGlobal?: number;
  rateLimitCount?: number;
  rateLimitWindowSeconds?: number;
}

export interface McpBatchPatchResult {
  policy: McpApiPolicy;
  updatedTools: McpToolName[];
  updatedEndpoints: McpEndpointName[];
  clampedTargets: string[];
}

function applyLimitBatchPatch(
  prev: McpConcurrencyLimitConfig,
  patch: Pick<
    McpBatchPatchInput,
    "maxConcurrentPerUser" | "maxConcurrentGlobal" | "rateLimitCount" | "rateLimitWindowSeconds"
  >,
  maxConcurrency: number,
): { next: McpConcurrencyLimitConfig; clamped: boolean } {
  let clamped = false;
  let nextUser = patch.maxConcurrentPerUser ?? prev.maxConcurrentPerUser;
  let nextGlobal = patch.maxConcurrentGlobal ?? prev.maxConcurrentGlobal;

  if (nextUser > maxConcurrency) {
    nextUser = maxConcurrency;
    clamped = true;
  }
  if (nextGlobal > maxConcurrency) {
    nextGlobal = maxConcurrency;
    clamped = true;
  }
  if (nextUser > nextGlobal) {
    if (patch.maxConcurrentPerUser !== undefined && patch.maxConcurrentGlobal === undefined) {
      nextGlobal = nextUser;
    } else {
      nextUser = nextGlobal;
      clamped = true;
    }
  }

  return {
    next: {
      maxConcurrentPerUser: nextUser,
      maxConcurrentGlobal: nextGlobal,
      rateLimitCount: patch.rateLimitCount ?? prev.rateLimitCount,
      rateLimitWindowSeconds: patch.rateLimitWindowSeconds ?? prev.rateLimitWindowSeconds,
    },
    clamped,
  };
}

/** Apply partial batch changes across arbitrary selected tools and/or metadata endpoints safely. */
export function applyMcpPolicyBatchPatch(
  policy: McpApiPolicy,
  patch: McpBatchPatchInput,
): McpBatchPatchResult {
  const toolNames = Array.from(new Set(patch.toolNames ?? [])).filter(isMcpToolName);
  const endpointNames = Array.from(new Set(patch.endpointNames ?? [])).filter((name): name is McpEndpointName =>
    Object.hasOwn(MCP_ENDPOINT_CATALOG_BY_NAME, name),
  );

  if (patch.points !== undefined && !isValidMcpPoints(patch.points)) {
    throw new McpPolicyValidationError(
      `批量设置的单次收费必须是 0–${MCP_MAX_TOOL_POINTS} 且最多 ${POINT_DECIMAL_PLACES} 位小数的数字。`,
    );
  }
  if (patch.maxConcurrentPerUser !== undefined) {
    intInRange(patch.maxConcurrentPerUser, 1, 500, "批量设置单账号并发上限");
  }
  if (patch.maxConcurrentGlobal !== undefined) {
    intInRange(patch.maxConcurrentGlobal, 1, 500, "批量设置全站并发上限");
  }
  if (
    patch.maxConcurrentPerUser !== undefined
    && patch.maxConcurrentGlobal !== undefined
    && patch.maxConcurrentPerUser > patch.maxConcurrentGlobal
  ) {
    throw new McpPolicyValidationError("批量设置的单账号并发上限不能大于全站并发上限。");
  }
  if (patch.rateLimitCount !== undefined) {
    intInRange(patch.rateLimitCount, 1, 100_000, "批量设置频控次数");
  }
  if (patch.rateLimitWindowSeconds !== undefined) {
    intInRange(patch.rateLimitWindowSeconds, 1, 86_400, "批量设置频控窗口秒数");
  }

  const nextTools = { ...policy.tools };
  const nextEndpoints = { ...policy.endpoints };
  const clampedTargets: string[] = [];

  for (const name of toolNames) {
    const meta = MCP_TOOL_CATALOG_BY_NAME[name];
    const prev = policy.tools[name];
    const { next, clamped } = applyLimitBatchPatch(prev, patch, meta.maxConcurrentLimit);
    if (clamped) clampedTargets.push(name);
    nextTools[name] = {
      enabled: patch.enabled ?? prev.enabled,
      points: patch.points ?? prev.points,
      ...next,
    };
  }

  for (const name of endpointNames) {
    const prev = policy.endpoints[name];
    const { next, clamped } = applyLimitBatchPatch(prev, patch, 500);
    if (clamped) clampedTargets.push(`/api/v1/${name}`);
    nextEndpoints[name] = {
      enabled: patch.enabled ?? prev.enabled,
      ...next,
    };
  }

  const validated = validateMcpApiPolicy({
    ...policy,
    endpoints: nextEndpoints,
    tools: nextTools,
  });

  return {
    policy: validated,
    updatedTools: toolNames,
    updatedEndpoints: endpointNames,
    clampedTargets,
  };
}
