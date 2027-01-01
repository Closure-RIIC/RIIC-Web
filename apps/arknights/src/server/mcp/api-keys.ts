import "@tanstack/react-start/server-only";

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { PublicApiError } from "@riic/platform-server/api-contract";
import { websiteAdminAccess } from "@riic/platform-server/auth/admin-access";
import { getDatabase } from "@riic/platform-server/db";
import { mcpApiKey, user } from "@riic/platform-server/db/schema";
import {
  canAccessMcpApi,
  MCP_TOOL_CATALOG,
  type McpAccessMode,
  type McpApiPolicy,
  type McpToolCategory,
  type McpToolName,
} from "../../mcp-policy.ts";
import { type BillingWalletView } from "../billing/service.ts";
import { resolveVerifiedMcpClientIp } from "./client-ip.ts";
import { getMcpApiPolicy, type LoadedMcpPolicy } from "./config.ts";
import { withMcpDbBudget } from "./db-gate.ts";
import { enforceMcpRateLimit, isMcpRateLimited, recordMcpRateLimitHit } from "./rate-limit.ts";
import { getMcpWalletReadOnly } from "./wallet-read.ts";

export const MCP_API_KEY_PREFIX = "riic_api_";
export const MCP_API_KEY_PATTERN = /^riic_api_[0-9a-f]{64}$/;
export const MCP_MAX_ACTIVE_KEYS_PER_USER = 10;
export const MCP_MAX_KEY_HISTORY_PER_USER = 50;
export const MCP_DEFAULT_SCOPES = ["tools:invoke"] as const;
const LAST_USED_THROTTLE_MS = 60_000;
const LAST_USED_CACHE_LIMIT = 10_000;
const AUTH_NEGATIVE_CACHE_TTL_MS = 30_000;
const AUTH_NEGATIVE_CACHE_MAX = 10_000;
const AUTH_FAIL_IP_LIMIT_PER_MIN = 60;
const AUTH_FAIL_IP_WINDOW_MS = 60_000;
const AUTH_FAIL_KEY_LIMIT_PER_MIN = 30;
const AUTH_FAIL_PREFIX_LIMIT_PER_MIN = 20;
const AUTH_DEGRADED_PREFIX_PROBES_PER_SEC = 2;
const AUTH_MAX_INFLIGHT_DISTINCT_PER_PREFIX = 2;
const AUTH_ACTIVE_PREFIX_TTL_MS = 1_500;
const AUTH_ACTIVE_PREFIX_MAX_TRACKED = 50_000;
const AUTH_UNKNOWN_PREFIX_PROBES_PER_SEC = 15;
const AUTH_UNKNOWN_PREFIX_MAX_INFLIGHT = 1;

export interface DbApiKeyAuthRecord {
  keyId: string;
  userId: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: unknown;
  status: string;
  expiresAt: Date | null;
  role: string | null;
  banned: boolean | null;
  emailVerified: boolean;
  accountCreatedAt: Date;
}

type NegativeAuthReason = "not_found" | "revoked" | "expired";

type CachedNegativeAuthRecord = {
  reason: NegativeAuthReason;
  expiresAtMs: number;
};

type McpApiKeyAuthCacheState = {
  negative: Map<string, CachedNegativeAuthRecord>;
  inFlightLookups: Map<string, Promise<DbApiKeyAuthRecord | null>>;
  inFlightByPrefix: Map<string, number>;
  unknownPrefixInFlight: number;
  activePrefixes: Set<string> | null;
  activePrefixesExpiresAtMs: number;
  prefixRefreshPromise: Promise<Set<string> | null> | null;
};

const authCacheGlobal = globalThis as typeof globalThis & {
  __aicMcpApiKeyAuthCache?: McpApiKeyAuthCacheState;
};

function getAuthCacheState(): McpApiKeyAuthCacheState {
  if (
    !authCacheGlobal.__aicMcpApiKeyAuthCache
    || !authCacheGlobal.__aicMcpApiKeyAuthCache.negative
    || !authCacheGlobal.__aicMcpApiKeyAuthCache.inFlightLookups
    || !authCacheGlobal.__aicMcpApiKeyAuthCache.inFlightByPrefix
  ) {
    authCacheGlobal.__aicMcpApiKeyAuthCache = {
      negative: new Map(),
      inFlightLookups: new Map(),
      inFlightByPrefix: new Map(),
      unknownPrefixInFlight: 0,
      activePrefixes: null,
      activePrefixesExpiresAtMs: 0,
      prefixRefreshPromise: null,
    };
  }
  return authCacheGlobal.__aicMcpApiKeyAuthCache;
}

function setBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * Updates in-memory negative/prefix caches when keys are created or revoked.
 * Because positive authentication is never cached across requests, user bans, role demotions,
 * account deletions, and revocations take effect immediately with 0ms lag.
 */
export function invalidateMcpApiKeyCache(target: {
  keyHash?: string;
  keyId?: string;
  userId?: string;
  createdKeyPrefix?: string;
}): void {
  const state = getAuthCacheState();
  if (target.keyHash) {
    state.negative.delete(target.keyHash);
  }
  if (target.createdKeyPrefix) {
    if (state.activePrefixes && state.activePrefixes.size < AUTH_ACTIVE_PREFIX_MAX_TRACKED) {
      state.activePrefixes.add(target.createdKeyPrefix);
    }
  } else if (target.keyId || target.userId || target.keyHash) {
    // Trigger timely refresh of active prefixes on next auth lookup.
    state.activePrefixesExpiresAtMs = 0;
  }
}

/** Test helper to clear API key auth caches, prefix index, and in-flight counters. */
export function resetMcpApiKeyAuthState(): void {
  const state = getAuthCacheState();
  state.negative.clear();
  state.inFlightLookups.clear();
  state.inFlightByPrefix.clear();
  state.unknownPrefixInFlight = 0;
  state.activePrefixes = null;
  state.activePrefixesExpiresAtMs = 0;
  state.prefixRefreshPromise = null;
}

export interface McpApiKeySummary {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  status: "active" | "revoked";
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface AuthenticatedMcpCaller {
  userId: string;
  isAdmin: boolean;
  emailVerified: boolean;
  accountCreatedAt: Date;
  apiKey: {
    id: string;
    name: string;
    keyPrefix: string;
    scopes: string[];
    expiresAt: string | null;
  };
  policy: McpApiPolicy;
}

export function generateRawMcpApiKey(): { rawKey: string; keyPrefix: string; keyHash: string } {
  const secret = randomBytes(32).toString("hex");
  const rawKey = `${MCP_API_KEY_PREFIX}${secret}`;
  return {
    rawKey,
    keyPrefix: rawKey.slice(0, MCP_API_KEY_PREFIX.length + 8),
    keyHash: hashMcpApiKey(rawKey),
  };
}

export function isValidMcpApiKeyFormat(value: unknown): value is string {
  return typeof value === "string" && MCP_API_KEY_PATTERN.test(value);
}

export function hashMcpApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export function verifyMcpApiKeyHash(rawKey: string, expectedHashHex: string): boolean {
  if (!isValidMcpApiKeyFormat(rawKey) || !/^[0-9a-f]{64}$/.test(expectedHashHex)) return false;
  const actual = Buffer.from(hashMcpApiKey(rawKey), "hex");
  const expected = Buffer.from(expectedHashHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function extractBearerToken(request: Request | Headers): string | null {
  const headers = request instanceof Headers ? request : request.headers;
  const header = headers.get("authorization")?.trim();
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1] ?? null;
}

export function validateApiKeyName(value: unknown): string {
  if (typeof value !== "string") {
    throw new PublicApiError("AIC-REQ-1001", { message: "API Key 名称必须是 1–64 个字符的文本。" });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) {
    throw new PublicApiError("AIC-REQ-1001", { message: "API Key 名称长度需在 1–64 个字符之间。" });
  }
  return trimmed;
}

export function parseApiKeyExpiresAt(expiresInDays: unknown, now = new Date()): Date | null {
  if (expiresInDays === undefined || expiresInDays === null) return null;
  if (typeof expiresInDays !== "number" || !Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
    throw new PublicApiError("AIC-REQ-1001", { message: "过期天数需为 1–365 的整数，或留空表示长期有效。" });
  }
  return new Date(now.getTime() + expiresInDays * 86_400_000);
}

function toSummary(row: typeof mcpApiKey.$inferSelect): McpApiKeySummary {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    scopes: Array.isArray(row.scopes) ? row.scopes : [...MCP_DEFAULT_SCOPES],
    status: row.status === "revoked" ? "revoked" : "active",
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listUserMcpApiKeys(userId: string): Promise<{
  keys: McpApiKeySummary[];
  activeCount: number;
  maxActiveKeys: number;
}> {
  const rows = await getDatabase()
    .select()
    .from(mcpApiKey)
    .where(and(eq(mcpApiKey.userId, userId), eq(mcpApiKey.status, "active")))
    .orderBy(desc(mcpApiKey.createdAt))
    .limit(50);
  const now = Date.now();
  const keys = rows.map(toSummary);
  const activeCount = rows.filter((row) => !row.expiresAt || row.expiresAt.getTime() > now).length;
  return { keys, activeCount, maxActiveKeys: MCP_MAX_ACTIVE_KEYS_PER_USER };
}

export function hasDuplicateActiveApiKeyName(
  existing: ReadonlyArray<{ name: string; status?: string; expiresAt?: Date | string | null }>,
  candidateName: string,
  nowMs = Date.now(),
): boolean {
  const target = candidateName.trim().toLowerCase();
  if (!target) return false;
  return existing.some((row) => {
    if (row.status === "revoked") return false;
    if (row.expiresAt) {
      const expiresMs = row.expiresAt instanceof Date ? row.expiresAt.getTime() : new Date(row.expiresAt).getTime();
      if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return false;
    }
    return row.name.trim().toLowerCase() === target;
  });
}

export function selectPrunableApiKeyIds(
  rows: ReadonlyArray<{
    id: string;
    status: string;
    createdAt: Date | string;
    revokedAt?: Date | string | null;
  }>,
  limit = MCP_MAX_KEY_HISTORY_PER_USER,
): string[] {
  if (rows.length <= limit) return [];
  const activeCount = rows.filter((row) => row.status === "active").length;
  const maxRevokedToKeep = Math.max(0, limit - activeCount);
  const toMs = (value: Date | string | null | undefined): number => {
    if (!value) return 0;
    const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isFinite(ms) ? ms : 0;
  };
  const revoked = rows
    .filter((row) => row.status === "revoked")
    .sort((a, b) => (
      toMs(b.createdAt) - toMs(a.createdAt)
      || toMs(b.revokedAt) - toMs(a.revokedAt)
      || b.id.localeCompare(a.id)
    ));
  return revoked.slice(maxRevokedToKeep).map((row) => row.id);
}

type DbExecutor = Pick<ReturnType<typeof getDatabase>, "select" | "delete">;

export async function pruneUserMcpApiKeyHistory(
  userId: string,
  executor: DbExecutor = getDatabase(),
  limit = MCP_MAX_KEY_HISTORY_PER_USER,
): Promise<number> {
  const rows = await executor
    .select({
      id: mcpApiKey.id,
      status: mcpApiKey.status,
      createdAt: mcpApiKey.createdAt,
      revokedAt: mcpApiKey.revokedAt,
    })
    .from(mcpApiKey)
    .where(eq(mcpApiKey.userId, userId));
  const prunableIds = selectPrunableApiKeyIds(rows, limit);
  if (prunableIds.length === 0) return 0;
  await executor
    .delete(mcpApiKey)
    .where(and(
      eq(mcpApiKey.userId, userId),
      eq(mcpApiKey.status, "revoked"),
      inArray(mcpApiKey.id, prunableIds),
    ));
  return prunableIds.length;
}

export async function createUserMcpApiKey(input: {
  userId: string;
  name: unknown;
  expiresInDays?: unknown;
}): Promise<{ apiKey: string; key: McpApiKeySummary }> {
  const name = validateApiKeyName(input.name);
  const now = new Date();
  const expiresAt = parseApiKeyExpiresAt(input.expiresInDays, now);
  return getDatabase().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`mcp-api-key:${input.userId}`}))`);
    const existing = await tx
      .select({ id: mcpApiKey.id, name: mcpApiKey.name, status: mcpApiKey.status, expiresAt: mcpApiKey.expiresAt })
      .from(mcpApiKey)
      .where(and(eq(mcpApiKey.userId, input.userId), eq(mcpApiKey.status, "active")));
    if (hasDuplicateActiveApiKeyName(existing, name, now.getTime())) {
      throw new PublicApiError("AIC-REQ-1001", {
        message: `已存在同名的有效 API Key「${name}」，请换一个名称或先删除原密钥。`,
      });
    }
    const activeCount = existing.filter((row) => !row.expiresAt || row.expiresAt.getTime() > now.getTime()).length;
    if (activeCount >= MCP_MAX_ACTIVE_KEYS_PER_USER) {
      throw new PublicApiError("AIC-REQ-1001", {
        message: `每个账号最多同时持有 ${MCP_MAX_ACTIVE_KEYS_PER_USER} 个有效 API Key，请先删除不再使用的密钥。`,
      });
    }
    const generated = generateRawMcpApiKey();
    const id = randomUUID();
    const [inserted] = await tx
      .insert(mcpApiKey)
      .values({
        id,
        userId: input.userId,
        name,
        keyPrefix: generated.keyPrefix,
        keyHash: generated.keyHash,
        scopes: [...MCP_DEFAULT_SCOPES],
        status: "active",
        expiresAt,
        createdAt: now,
      })
      .returning();
    if (!inserted) throw new PublicApiError("AIC-SYS-5000");
    await pruneUserMcpApiKeyHistory(input.userId, tx);
    invalidateMcpApiKeyCache({ keyHash: generated.keyHash, createdKeyPrefix: generated.keyPrefix });
    return { apiKey: generated.rawKey, key: toSummary(inserted) };
  });
}

export async function revokeUserMcpApiKey(userId: string, keyId: string): Promise<{ revoked: true; id: string }> {
  if (!/^[0-9a-f-]{36}$/i.test(keyId)) {
    throw new PublicApiError("AIC-DATA-8004", { message: "指定的 API Key 不存在。" });
  }
  const revokedHash = await getDatabase().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`mcp-api-key:${userId}`}))`);
    const [existing] = await tx
      .select({ id: mcpApiKey.id, status: mcpApiKey.status, keyHash: mcpApiKey.keyHash })
      .from(mcpApiKey)
      .where(and(eq(mcpApiKey.id, keyId), eq(mcpApiKey.userId, userId)))
      .limit(1);
    if (!existing) {
      throw new PublicApiError("AIC-DATA-8004", { message: "指定的 API Key 不存在。" });
    }
    if (existing.status !== "revoked") {
      await tx
        .update(mcpApiKey)
        .set({ status: "revoked", revokedAt: new Date() })
        .where(and(eq(mcpApiKey.id, keyId), eq(mcpApiKey.userId, userId)));
    }
    await pruneUserMcpApiKeyHistory(userId, tx);
    return existing.keyHash;
  });
  invalidateMcpApiKeyCache({ keyId, keyHash: revokedHash });
  return { revoked: true, id: keyId };
}

const lastUsedState = globalThis as typeof globalThis & { __aicMcpLastUsed?: Map<string, number> };
function touchApiKeyLastUsedBestEffort(keyId: string): void {
  const map = lastUsedState.__aicMcpLastUsed ??= new Map<string, number>();
  const now = Date.now();
  const prev = map.get(keyId);
  if (prev && now - prev < LAST_USED_THROTTLE_MS) return;
  if (map.size >= LAST_USED_CACHE_LIMIT) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest) map.delete(oldest);
  }
  map.set(keyId, now);
  void withMcpDbBudget(() => getDatabase()
    .update(mcpApiKey)
    .set({ lastUsedAt: new Date(now) })
    .where(eq(mcpApiKey.id, keyId)))
    .catch(() => undefined);
}

/** 验证网站登录用户是否有权使用 API Key 管理接口。 */
export async function assertWebsiteUserCanManageMcpKeys(
  userId: string,
  options: { allowUnverified?: boolean } = {},
): Promise<{ isAdmin: boolean; policy: McpApiPolicy }> {
  const { policy } = await getMcpApiPolicy();
  if (policy.accessMode === "disabled") {
    throw new PublicApiError("AIC-AUTH-2007", { message: "当前站点暂未开放 API 服务。" });
  }
  const [account] = await getDatabase()
    .select({ role: user.role, banned: user.banned, emailVerified: user.emailVerified })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!account || account.banned) {
    throw new PublicApiError("AIC-AUTH-2009", { message: "当前账号不可使用 API 服务。" });
  }
  const isAdmin = websiteAdminAccess(userId, account.role).isAdmin;
  if (!canAccessMcpApi(policy.accessMode, isAdmin)) {
    throw new PublicApiError("AIC-AUTH-2009", { message: "当前 API 服务仅对管理员开放。" });
  }
  if (!options.allowUnverified && !account.emailVerified) {
    throw new PublicApiError("AIC-AUTH-2009", { message: "请先完成邮箱验证后再创建或管理 API Key。" });
  }
  return { isAdmin, policy };
}

export interface WebsiteMcpApiKeysAccessState {
  accessMode: McpAccessMode;
  visible: boolean;
  signedIn: boolean;
  emailVerified: boolean;
  canManage: boolean;
  maxActiveKeys: number;
  wallet: BillingWalletView | null;
  tools: Array<{
    name: McpToolName;
    titleZh: string;
    titleEn: string;
    category: McpToolCategory;
    points: number;
    maxConcurrentPerUser: number;
    rateLimitCount: number;
    rateLimitWindowSeconds: number;
  }>;
}

/** Pure visibility & capability calculation for the user-facing /api-keys page and account menu. */
export function resolveWebsiteMcpKeyAccessState(input: {
  policy: McpApiPolicy;
  signedIn: boolean;
  active: boolean;
  emailVerified: boolean;
  isAdmin: boolean;
  wallet: BillingWalletView | null;
}): WebsiteMcpApiKeysAccessState {
  const { policy, signedIn, active, emailVerified, isAdmin, wallet } = input;
  const visible = policy.accessMode === "public"
    ? (!signedIn || active)
    : policy.accessMode === "admin"
      ? (signedIn && active && isAdmin)
      : false;
  const canManage = visible && signedIn && active && emailVerified;
  const tools = visible
    ? MCP_TOOL_CATALOG
        .filter((meta) => policy.tools[meta.name].enabled)
        .map((meta) => {
          const entry = policy.tools[meta.name];
          return {
            name: meta.name,
            titleZh: meta.titleZh,
            titleEn: meta.titleEn,
            category: meta.category,
            points: entry.points,
            maxConcurrentPerUser: entry.maxConcurrentPerUser,
            rateLimitCount: entry.rateLimitCount,
            rateLimitWindowSeconds: entry.rateLimitWindowSeconds,
          };
        })
    : [];
  return {
    accessMode: policy.accessMode,
    visible,
    signedIn,
    emailVerified: signedIn && active && emailVerified,
    canManage,
    maxActiveKeys: MCP_MAX_ACTIVE_KEYS_PER_USER,
    wallet: canManage ? wallet : null,
    tools,
  };
}

export async function getWebsiteMcpApiKeysAccess(userId: string | null): Promise<WebsiteMcpApiKeysAccessState> {
  const { policy } = await getMcpApiPolicy();
  if (!userId) {
    return resolveWebsiteMcpKeyAccessState({
      policy,
      signedIn: false,
      active: false,
      emailVerified: false,
      isAdmin: false,
      wallet: null,
    });
  }
  const [account] = await getDatabase()
    .select({ role: user.role, banned: user.banned, emailVerified: user.emailVerified })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  const active = Boolean(account && !account.banned);
  const emailVerified = Boolean(account?.emailVerified);
  const isAdmin = active && websiteAdminAccess(userId, account?.role ?? null).isAdmin;
  const canManage = canAccessMcpApi(policy.accessMode, isAdmin) && active && emailVerified;
  const wallet = canManage ? await getMcpWalletReadOnly(userId).catch(() => null) : null;
  return resolveWebsiteMcpKeyAccessState({
    policy,
    signedIn: true,
    active,
    emailVerified,
    isAdmin,
    wallet,
  });
}

export interface AuthenticateMcpApiKeyDeps {
  getPolicy?: () => Promise<LoadedMcpPolicy>;
  lookupByHash?: (digest: string) => Promise<DbApiKeyAuthRecord | null>;
  loadActivePrefixes?: () => Promise<readonly string[] | null>;
  resolveVerifiedIp?: (request: Request | Headers) => string | null;
  touchLastUsed?: (keyId: string) => void;
  nowMs?: () => number;
  negativeCacheTtlMs?: number;
  activePrefixTtlMs?: number;
  authFailLimitPerMin?: number;
  authFailPrefixLimitPerMin?: number;
  degradedPrefixProbesPerSec?: number;
  unknownPrefixProbesPerSec?: number;
  useDbBudget?: boolean;
}

async function defaultLoadActivePrefixes(): Promise<readonly string[] | null> {
  if (!process.env.DATABASE_URL?.trim()) return null;
  const rows = await getDatabase()
    .selectDistinct({ keyPrefix: mcpApiKey.keyPrefix })
    .from(mcpApiKey)
    .where(eq(mcpApiKey.status, "active"))
    .limit(AUTH_ACTIVE_PREFIX_MAX_TRACKED + 1);
  if (rows.length > AUTH_ACTIVE_PREFIX_MAX_TRACKED) {
    // At mega scale (>50k active prefixes), disable prefix rejection safely.
    return null;
  }
  return rows.map((row) => row.keyPrefix);
}

async function defaultLookupApiKeyByHash(digest: string): Promise<DbApiKeyAuthRecord | null> {
  const [record] = await getDatabase()
    .select({
      keyId: mcpApiKey.id,
      userId: mcpApiKey.userId,
      name: mcpApiKey.name,
      keyPrefix: mcpApiKey.keyPrefix,
      keyHash: mcpApiKey.keyHash,
      scopes: mcpApiKey.scopes,
      status: mcpApiKey.status,
      expiresAt: mcpApiKey.expiresAt,
      role: user.role,
      banned: user.banned,
      emailVerified: user.emailVerified,
      accountCreatedAt: user.createdAt,
    })
    .from(mcpApiKey)
    .innerJoin(user, eq(user.id, mcpApiKey.userId))
    .where(eq(mcpApiKey.keyHash, digest))
    .limit(1);
  return record ?? null;
}

function negativeAuthError(reason: NegativeAuthReason): PublicApiError {
  if (reason === "revoked") {
    return new PublicApiError("AIC-AUTH-2008", { message: "该 API Key 已失效或已删除，请重新生成。" });
  }
  if (reason === "expired") {
    return new PublicApiError("AIC-AUTH-2008", { message: "该 API Key 已过期，请重新生成。" });
  }
  return new PublicApiError("AIC-AUTH-2008", { message: "API Key 无效或不存在。" });
}

function assertNotAuthFloodedIp(verifiedIp: string | null, limit: number, now: number): void {
  if (!verifiedIp) return;
  const check = isMcpRateLimited("mcp:auth_fail:ip", verifiedIp, limit, { now });
  if (check.limited) {
    throw new PublicApiError("AIC-RATE-6001", {
      message: "无效 API Key 尝试过于频繁，请稍后重试。",
      retryAfter: check.retryAfter ?? 60,
    });
  }
}

function recordAuthFailureForIp(verifiedIp: string | null, now: number): void {
  if (!verifiedIp) return;
  recordMcpRateLimitHit("mcp:auth_fail:ip", verifiedIp, AUTH_FAIL_IP_WINDOW_MS, { now });
}

async function getFreshActivePrefixes(
  authState: McpApiKeyAuthCacheState,
  loadActivePrefixes: () => Promise<readonly string[] | null>,
  ttlMs: number,
  now: number,
  useDbBudget: boolean,
): Promise<Set<string> | null> {
  if (authState.activePrefixes !== null && authState.activePrefixesExpiresAtMs > now) {
    return authState.activePrefixes;
  }
  if (!authState.prefixRefreshPromise) {
    const runLoad = async (): Promise<Set<string> | null> => {
      try {
        const list = useDbBudget
          ? await withMcpDbBudget(() => loadActivePrefixes())
          : await loadActivePrefixes();
        if (list === null) {
          authState.activePrefixes = null;
          authState.activePrefixesExpiresAtMs = Date.now() + ttlMs;
          return null;
        }
        const nextSet = new Set(list);
        authState.activePrefixes = nextSet;
        authState.activePrefixesExpiresAtMs = Date.now() + ttlMs;
        return nextSet;
      } catch {
        // Keep previous known set if available; otherwise degrade safely without rejecting valid keys.
        return authState.activePrefixes;
      }
    };
    authState.prefixRefreshPromise = runLoad().finally(() => {
      authState.prefixRefreshPromise = null;
    });
  }
  return authState.prefixRefreshPromise;
}

/**
 * 验证 MCP 外部请求的 Bearer API Key、账号状态与全局访问开关：
 * - 零正向跨请求缓存：用户封禁、降权、注销与吊销 0ms 立即生效，仅做同瞬时单飞去重（single-flight）；
 * - 活跃 Key 前缀双通道隔离：合法冷启动 Key 命中 32-bit 前缀白名单走快车道，随机假 Key 无法抢占槽位；
 * - 负缓存 + IP 失败限流 + 未知前缀速率保护 + MCP 专用 DB 并发预算，保护共享 10 连接池。
 */
export async function authenticateMcpApiKey(
  request: Request | Headers,
  requiredScope = "tools:invoke",
  deps: AuthenticateMcpApiKeyDeps = {},
): Promise<AuthenticatedMcpCaller> {
  const getPolicy = deps.getPolicy ?? getMcpApiPolicy;
  const lookupByHash = deps.lookupByHash ?? defaultLookupApiKeyByHash;
  const loadActivePrefixes = deps.loadActivePrefixes
    ?? (deps.lookupByHash ? async () => null : defaultLoadActivePrefixes);
  const resolveVerifiedIp = deps.resolveVerifiedIp ?? resolveVerifiedMcpClientIp;
  const touchLastUsed = deps.touchLastUsed ?? touchApiKeyLastUsedBestEffort;
  const now = (deps.nowMs ?? (() => Date.now()))();
  const negativeTtlMs = deps.negativeCacheTtlMs ?? AUTH_NEGATIVE_CACHE_TTL_MS;
  const activePrefixTtlMs = deps.activePrefixTtlMs ?? AUTH_ACTIVE_PREFIX_TTL_MS;
  const authFailLimit = deps.authFailLimitPerMin ?? AUTH_FAIL_IP_LIMIT_PER_MIN;
  const authFailPrefixLimit = deps.authFailPrefixLimitPerMin ?? AUTH_FAIL_PREFIX_LIMIT_PER_MIN;
  const degradedPrefixProbesPerSec = deps.degradedPrefixProbesPerSec ?? AUTH_DEGRADED_PREFIX_PROBES_PER_SEC;
  const unknownPrefixProbesPerSec = deps.unknownPrefixProbesPerSec ?? AUTH_UNKNOWN_PREFIX_PROBES_PER_SEC;
  const useDbBudget = deps.useDbBudget ?? !deps.lookupByHash;

  const { policy } = await getPolicy();
  if (policy.accessMode === "disabled") {
    throw new PublicApiError("AIC-AUTH-2007", { message: "当前站点暂未开放 API 服务。" });
  }

  const verifiedIp = resolveVerifiedIp(request);
  const rawKey = extractBearerToken(request);
  if (!rawKey || !isValidMcpApiKeyFormat(rawKey)) {
    assertNotAuthFloodedIp(verifiedIp, authFailLimit, now);
    recordAuthFailureForIp(verifiedIp, now);
    throw new PublicApiError("AIC-AUTH-2008", { message: "缺少或无效的 API Key，请使用 Authorization: Bearer riic_api_...。" });
  }

  const digest = hashMcpApiKey(rawKey);
  const keyPrefix = rawKey.slice(0, MCP_API_KEY_PREFIX.length + 8);
  const authState = getAuthCacheState();

  // 1. Negative cache for repeated invalid / revoked / expired keys (0 DB queries).
  const cachedNegative = authState.negative.get(digest);
  if (cachedNegative) {
    if (cachedNegative.expiresAtMs > now) {
      assertNotAuthFloodedIp(verifiedIp, authFailLimit, now);
      recordAuthFailureForIp(verifiedIp, now);
      throw negativeAuthError(cachedNegative.reason);
    }
    authState.negative.delete(digest);
  }

  // 2. Pre-DB IP auth failure flood gate & per-key spam gate (protects against banned-key loops).
  assertNotAuthFloodedIp(verifiedIp, authFailLimit, now);
  const keyFailCheck = isMcpRateLimited("mcp:auth_fail:key", digest, AUTH_FAIL_KEY_LIMIT_PER_MIN, { now });
  if (keyFailCheck.limited) {
    throw new PublicApiError("AIC-RATE-6001", {
      message: "当前 API Key 鉴权失败次数过多，请稍后重试。",
      retryAfter: keyFailCheck.retryAfter ?? 60,
    });
  }

  // 3. Single-flight deduplication + Active Key-Prefix two-lane isolation.
  let lookupPromise = authState.inFlightLookups.get(digest);
  if (!lookupPromise) {
    const activePrefixes = await getFreshActivePrefixes(
      authState,
      loadActivePrefixes,
      activePrefixTtlMs,
      now,
      useDbBudget,
    );
    // Re-check after awaiting prefix refresh so simultaneous cold callers still coalesce into 1 DB query.
    lookupPromise = authState.inFlightLookups.get(digest);
    if (!lookupPromise) {
      const prefixKnown = activePrefixes === null || activePrefixes.has(keyPrefix);
      const prefixDegraded = prefixKnown
        && isMcpRateLimited("mcp:auth_fail:prefix", keyPrefix, authFailPrefixLimit, { now }).limited;

      const startPrefixTrackedLookup = (maxDistinctInFlightForPrefix: number): Promise<DbApiKeyAuthRecord | null> => {
        const currentPrefixInFlight = authState.inFlightByPrefix.get(keyPrefix) ?? 0;
        if (currentPrefixInFlight >= maxDistinctInFlightForPrefix) {
          recordAuthFailureForIp(verifiedIp, now);
          throw new PublicApiError("AIC-RATE-6001", {
            message: "该 API Key 前缀并发鉴权探测过多，请稍后重试。",
            retryAfter: 1,
          });
        }
        authState.inFlightByPrefix.set(keyPrefix, currentPrefixInFlight + 1);
        return Promise.resolve()
          .then(() => (useDbBudget ? withMcpDbBudget(() => lookupByHash(digest)) : lookupByHash(digest)))
          .finally(() => {
            const nextCount = (authState.inFlightByPrefix.get(keyPrefix) ?? 1) - 1;
            if (nextCount <= 0) authState.inFlightByPrefix.delete(keyPrefix);
            else authState.inFlightByPrefix.set(keyPrefix, nextCount);
            authState.inFlightLookups.delete(digest);
          });
      };

      if (prefixKnown && !prefixDegraded) {
        // Fast lane for legitimate active keys:
        // - Identical real keys coalesce via inFlightLookups (only 1 distinct digest regardless of concurrency).
        // - Distinct-digest cap per prefix (2) stops own-prefix + random-suffix floods on millisecond 0
        //   before they can fill db-gate's queue or starve unrelated tenants (R3-1).
        lookupPromise = startPrefixTrackedLookup(AUTH_MAX_INFLIGHT_DISTINCT_PER_PREFIX);
        authState.inFlightLookups.set(digest, lookupPromise);
      } else if (prefixKnown && prefixDegraded) {
        // Degraded single-prefix lane: isolates an abused prefix to 2 probes/sec & 1 slot
        // without affecting any other tenant's prefix or the shared unknown-prefix lane.
        try {
          enforceMcpRateLimit("mcp:auth_degraded_prefix", keyPrefix, degradedPrefixProbesPerSec, 1_000, "AIC-RATE-6001", { now });
        } catch (err) {
          recordAuthFailureForIp(verifiedIp, now);
          throw err;
        }
        lookupPromise = startPrefixTrackedLookup(1);
        authState.inFlightLookups.set(digest, lookupPromise);
      } else {
        // Slow probe lane for unknown 32-bit prefixes (99.99999998% random fake keys):
        // throttled strictly so fake-key floods cannot touch the DB pool or starve real cold users.
        try {
          enforceMcpRateLimit("mcp:auth_unknown_prefix:global", "global", unknownPrefixProbesPerSec, 1_000, "AIC-RATE-6001", { now });
        } catch (err) {
          recordAuthFailureForIp(verifiedIp, now);
          throw err;
        }
        if (authState.unknownPrefixInFlight >= AUTH_UNKNOWN_PREFIX_MAX_INFLIGHT) {
          recordAuthFailureForIp(verifiedIp, now);
          throw new PublicApiError("AIC-RATE-6001", {
            message: "无效 API Key 请求过于频繁，请稍后重试。",
            retryAfter: 1,
          });
        }
        authState.unknownPrefixInFlight += 1;
        lookupPromise = Promise.resolve()
          .then(() => (useDbBudget ? withMcpDbBudget(() => lookupByHash(digest)) : lookupByHash(digest)))
          .finally(() => {
            authState.unknownPrefixInFlight = Math.max(0, authState.unknownPrefixInFlight - 1);
            authState.inFlightLookups.delete(digest);
          });
        authState.inFlightLookups.set(digest, lookupPromise);
      }
    }
  }

  const record = await lookupPromise;

  if (!record || !verifyMcpApiKeyHash(rawKey, record.keyHash)) {
    if (negativeTtlMs > 0) {
      setBoundedMapEntry(authState.negative, digest, { reason: "not_found", expiresAtMs: now + negativeTtlMs }, AUTH_NEGATIVE_CACHE_MAX);
    }
    recordAuthFailureForIp(verifiedIp, now);
    recordMcpRateLimitHit("mcp:auth_fail:prefix", keyPrefix, AUTH_FAIL_IP_WINDOW_MS, { now });
    throw negativeAuthError("not_found");
  }
  if (record.status !== "active") {
    if (negativeTtlMs > 0) {
      setBoundedMapEntry(authState.negative, digest, { reason: "revoked", expiresAtMs: now + negativeTtlMs }, AUTH_NEGATIVE_CACHE_MAX);
    }
    recordAuthFailureForIp(verifiedIp, now);
    throw negativeAuthError("revoked");
  }
  if (record.expiresAt && record.expiresAt.getTime() <= now) {
    if (negativeTtlMs > 0) {
      setBoundedMapEntry(authState.negative, digest, { reason: "expired", expiresAtMs: now + negativeTtlMs }, AUTH_NEGATIVE_CACHE_MAX);
    }
    recordAuthFailureForIp(verifiedIp, now);
    throw negativeAuthError("expired");
  }

  // Promote newly discovered active prefix (e.g. created in another process) into the fast lane immediately.
  if (authState.activePrefixes && authState.activePrefixes.size < AUTH_ACTIVE_PREFIX_MAX_TRACKED) {
    authState.activePrefixes.add(record.keyPrefix);
  }

  if (record.banned) {
    recordMcpRateLimitHit("mcp:auth_fail:key", digest, AUTH_FAIL_IP_WINDOW_MS, { now });
    throw new PublicApiError("AIC-AUTH-2009", { message: "当前账号已被封禁，无法使用 API 服务。" });
  }
  if (!record.emailVerified) {
    recordMcpRateLimitHit("mcp:auth_fail:key", digest, AUTH_FAIL_IP_WINDOW_MS, { now });
    throw new PublicApiError("AIC-AUTH-2009", { message: "当前账号尚未完成邮箱验证，暂不可调用 API 服务。" });
  }
  const isAdmin = websiteAdminAccess(record.userId, record.role).isAdmin;
  const scopes = Array.isArray(record.scopes) ? (record.scopes as string[]) : [...MCP_DEFAULT_SCOPES];

  if (!canAccessMcpApi(policy.accessMode, isAdmin)) {
    throw new PublicApiError("AIC-AUTH-2009", { message: "当前 API 服务仅对管理员开放。" });
  }
  if (requiredScope && !scopes.includes(requiredScope)) {
    throw new PublicApiError("AIC-AUTH-2009", { message: `该 API Key 缺少所需权限：${requiredScope}。` });
  }
  touchLastUsed(record.keyId);
  return {
    userId: record.userId,
    isAdmin,
    emailVerified: record.emailVerified,
    accountCreatedAt: record.accountCreatedAt,
    apiKey: {
      id: record.keyId,
      name: record.name,
      keyPrefix: record.keyPrefix,
      scopes,
      expiresAt: record.expiresAt?.toISOString() ?? null,
    },
    policy,
  };
}
