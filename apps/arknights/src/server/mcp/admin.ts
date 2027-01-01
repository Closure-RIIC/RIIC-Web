import "@tanstack/react-start/server-only";

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { PublicApiError } from "@riic/platform-server/api-contract";
import { getDatabase, getDatabasePool } from "@riic/platform-server/db";
import { billingAdminAudit, mcpApiKey } from "@riic/platform-server/db/schema";
import {
  defaultMcpApiPolicy,
  MCP_TOOL_NAMES,
  McpPolicyValidationError,
  validateMcpApiPolicy,
} from "../../mcp-policy.ts";
import {
  invalidateMcpApiKeyCache,
  MCP_MAX_KEY_HISTORY_PER_USER,
  pruneUserMcpApiKeyHistory,
} from "./api-keys.ts";
import { getMcpApiPolicy, saveMcpApiPolicy } from "./config.ts";
import { getPendingMcpApiMetrics } from "./metrics.ts";

export interface AdminMcpKeyRecord {
  id: string;
  userId: string;
  userName: string | null;
  userEmail: string | null;
  name: string;
  keyPrefix: string;
  status: "active" | "revoked";
  scopes: string[];
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface AdminMcpToolStat {
  toolName: string;
  totalCalls: number;
  completedCalls: number;
  failedCalls: number;
  chargedPoints: number;
}

export interface AdminMcpAuditItem {
  id: string;
  action: string;
  target: string;
  reason: string;
  actorId: string | null;
  actorEmail: string | null;
  createdAt: string;
}

function requireReason(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 200) {
    throw new PublicApiError("AIC-REQ-1001", { message: "变更原因不能为空，且不能超过 200 字。" });
  }
  return value.trim();
}

export async function getAdminMcpOverview(params: URLSearchParams) {
  const daysRaw = Number(params.get("days") ?? 7);
  const days = daysRaw === 1 || daysRaw === 30 ? daysRaw : 7;
  const q = (params.get("q") ?? "").trim().slice(0, 120);
  const statusFilter = params.get("status") === "active" || params.get("status") === "revoked"
    ? params.get("status")!
    : "";

  const [loaded, pool] = await Promise.all([
    getMcpApiPolicy({ forceRefresh: true }),
    Promise.resolve(getDatabasePool()),
  ]);

  const since = new Date(Date.now() - days * 86_400_000);
  const [summaryQuery, byToolQuery, metricsByApiQuery, keysQuery, activeKeyCountQuery, auditQuery] = await Promise.all([
    pool.query<{ completed_calls: number; failed_calls: number; charged_points: string }>(
      `SELECT
        count(*) FILTER (WHERE status = 'completed')::int AS completed_calls,
        count(*) FILTER (WHERE status = 'failed')::int AS failed_calls,
        coalesce(sum(points) FILTER (WHERE status = 'completed'), 0)::text AS charged_points
       FROM app.agent_usage
       WHERE metadata->>'channel' IN ('api', 'mcp') AND created_at >= $1`,
      [since],
    ),
    pool.query<{ tool_name: string; completed_calls: number; failed_calls: number; charged_points: string }>(
      `SELECT
        tool_name,
        count(*) FILTER (WHERE status = 'completed')::int AS completed_calls,
        count(*) FILTER (WHERE status = 'failed')::int AS failed_calls,
        coalesce(sum(points) FILTER (WHERE status = 'completed'), 0)::text AS charged_points
       FROM app.agent_usage
       WHERE metadata->>'channel' IN ('api', 'mcp') AND created_at >= $1
       GROUP BY tool_name
       ORDER BY completed_calls DESC, tool_name ASC`,
      [since],
    ),
    pool.query<{ api_name: string; request_count: number }>(
      `SELECT api_name, coalesce(sum(request_count), 0)::int AS request_count
       FROM app.mcp_api_metrics
       WHERE bucket_minute >= $1
       GROUP BY api_name`,
      [since],
    ),
    pool.query<{
      id: string;
      user_id: string;
      user_name: string | null;
      user_email: string | null;
      name: string;
      key_prefix: string;
      status: string;
      scopes: string[];
      last_used_at: Date | null;
      expires_at: Date | null;
      revoked_at: Date | null;
      created_at: Date;
    }>(
      `WITH ranked_keys AS (
        SELECT
          k.id, k.user_id, k.name, k.key_prefix, k.status, k.scopes,
          k.last_used_at, k.expires_at, k.revoked_at, k.created_at,
          row_number() OVER (
            PARTITION BY k.user_id
            ORDER BY (CASE WHEN k.status = 'active' THEN 0 ELSE 1 END) ASC, k.created_at DESC, k.id DESC
          ) AS user_rank
        FROM app.mcp_api_key k
      )
      SELECT k.id, k.user_id, u.name AS user_name, u.email AS user_email, k.name, k.key_prefix,
        k.status, k.scopes, k.last_used_at, k.expires_at, k.revoked_at, k.created_at
      FROM ranked_keys k
      LEFT JOIN public."user" u ON u.id = k.user_id
      WHERE k.user_rank <= $3
        AND ($1 = '' OR concat_ws(' ', k.id, k.user_id, k.name, k.key_prefix, u.name, u.email) ILIKE '%' || $1 || '%')
        AND ($2 = '' OR k.status = $2)
      ORDER BY k.created_at DESC
      LIMIT 60`,
      [q, statusFilter, MCP_MAX_KEY_HISTORY_PER_USER],
    ),
    pool.query<{ active_keys: number }>(
      `SELECT count(*)::int AS active_keys
       FROM app.mcp_api_key
       WHERE status = 'active' AND (expires_at IS NULL OR expires_at > now())`,
    ),
    pool.query<{
      id: string;
      action: string;
      target: string;
      reason: string;
      actor_id: string | null;
      actor_email: string | null;
      created_at: Date;
    }>(
      `SELECT a.id, a.action, a.target, a.reason, a.actor_id, u.email AS actor_email, a.created_at
       FROM app.billing_admin_audit a
       LEFT JOIN public."user" u ON u.id = a.actor_id
       WHERE a.action IN ('mcp_policy_update', 'mcp_key_revoke')
       ORDER BY a.created_at DESC
       LIMIT 20`,
    ),
  ]);

  const usageByTool = new Map(byToolQuery.rows.map((row) => [row.tool_name, row]));
  const metricRequestsByApi = new Map<string, number>();
  for (const row of metricsByApiQuery.rows) {
    metricRequestsByApi.set(row.api_name, Number(row.request_count ?? 0));
  }
  for (const pending of getPendingMcpApiMetrics()) {
    if (pending.bucketMinuteMs >= since.getTime()) {
      metricRequestsByApi.set(
        pending.apiName,
        (metricRequestsByApi.get(pending.apiName) ?? 0) + pending.requestCount,
      );
    }
  }
  const byTool: AdminMcpToolStat[] = MCP_TOOL_NAMES.map((toolName) => {
    const usage = usageByTool.get(toolName);
    const completedCalls = Number(usage?.completed_calls ?? 0);
    const failedCalls = Number(usage?.failed_calls ?? 0);
    const chargedPoints = Number(usage?.charged_points ?? 0);
    const metricRequests = metricRequestsByApi.get(toolName) ?? 0;
    return {
      toolName,
      totalCalls: Math.max(metricRequests, completedCalls),
      completedCalls,
      failedCalls,
      chargedPoints,
    };
  });

  const summaryRow = summaryQuery.rows[0];
  return {
    policy: loaded.policy,
    defaults: defaultMcpApiPolicy({}),
    source: loaded.source,
    updatedAt: loaded.updatedAt,
    stats: {
      days,
      activeKeys: Number(activeKeyCountQuery.rows[0]?.active_keys ?? 0),
      completedCalls: Number(summaryRow?.completed_calls ?? 0),
      failedCalls: Number(summaryRow?.failed_calls ?? 0),
      chargedPoints: Number(summaryRow?.charged_points ?? 0),
      byTool,
    },
    keys: keysQuery.rows.map((row): AdminMcpKeyRecord => ({
      id: row.id,
      userId: row.user_id,
      userName: row.user_name,
      userEmail: row.user_email,
      name: row.name,
      keyPrefix: row.key_prefix,
      status: row.status === "revoked" ? "revoked" : "active",
      scopes: Array.isArray(row.scopes) ? row.scopes : ["tools:invoke"],
      lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
      expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
      revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
      createdAt: new Date(row.created_at).toISOString(),
    })),
    recentAudit: auditQuery.rows.map((row): AdminMcpAuditItem => ({
      id: row.id,
      action: row.action,
      target: row.target,
      reason: row.reason,
      actorId: row.actor_id,
      actorEmail: row.actor_email,
      createdAt: new Date(row.created_at).toISOString(),
    })),
  };
}

export async function updateAdminMcpPolicy(actorId: string, body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new PublicApiError("AIC-REQ-1001", { message: "请求体格式无效。" });
  }
  const raw = body as Record<string, unknown>;
  const reason = requireReason(raw.reason);
  let validated;
  try {
    validated = validateMcpApiPolicy(raw.policy ?? raw);
  } catch (error) {
    if (error instanceof McpPolicyValidationError) {
      throw new PublicApiError("AIC-REQ-1001", { message: error.message, cause: error });
    }
    throw error;
  }
  const previous = await getMcpApiPolicy({ forceRefresh: true });
  if ("expectedUpdatedAt" in raw) {
    const expected = raw.expectedUpdatedAt === null
      ? null
      : typeof raw.expectedUpdatedAt === "string"
        ? raw.expectedUpdatedAt.trim() || null
        : undefined;
    if (expected === undefined) {
      throw new PublicApiError("AIC-REQ-1001", { message: "expectedUpdatedAt 必须是时间字符串或 null。" });
    }
    if (previous.updatedAt !== expected) {
      throw new PublicApiError("AIC-PLAN-3005", {
        message: "API 策略已被其他管理员更新，请刷新页面后重新保存。",
      });
    }
  }
  const saved = await saveMcpApiPolicy(validated);
  await getDatabase().insert(billingAdminAudit).values({
    id: randomUUID(),
    actorId,
    action: "mcp_policy_update",
    target: "mcp.api.policy",
    reason,
    idempotencyKey: `mcp_policy:${randomUUID()}`,
    details: {
      previousAccessMode: previous.policy.accessMode,
      nextAccessMode: saved.policy.accessMode,
      endpoints: saved.policy.endpoints,
      tools: saved.policy.tools,
      globalGuards: saved.policy.globalGuards,
    },
  });
  return saved;
}

export async function revokeAdminMcpApiKey(actorId: string, keyId: string, body: unknown) {
  if (!/^[0-9a-f-]{36}$/i.test(keyId)) {
    throw new PublicApiError("AIC-DATA-8004", { message: "指定的 API Key 不存在。" });
  }
  const reason = requireReason(
    body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).reason : undefined,
  );
  const db = getDatabase();
  const revoked = await db.transaction(async (tx) => {
    const [initial] = await tx
      .select({ id: mcpApiKey.id, userId: mcpApiKey.userId })
      .from(mcpApiKey)
      .where(eq(mcpApiKey.id, keyId))
      .limit(1);
    if (!initial) {
      throw new PublicApiError("AIC-DATA-8004", { message: "指定的 API Key 不存在。" });
    }
    // Serialize with user-side create/delete operations on the same owner account.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`mcp-api-key:${initial.userId}`}))`);
    const [existing] = await tx
      .select()
      .from(mcpApiKey)
      .where(eq(mcpApiKey.id, keyId))
      .limit(1);
    if (!existing) {
      throw new PublicApiError("AIC-DATA-8004", { message: "指定的 API Key 不存在。" });
    }
    if (existing.status !== "revoked") {
      await tx.update(mcpApiKey)
        .set({ status: "revoked", revokedAt: new Date() })
        .where(eq(mcpApiKey.id, keyId));
      await tx.insert(billingAdminAudit).values({
        id: randomUUID(),
        actorId,
        action: "mcp_key_revoke",
        target: existing.id,
        reason,
        idempotencyKey: `mcp_key_revoke:${existing.id}:${randomUUID()}`,
        details: {
          keyPrefix: existing.keyPrefix,
          ownerUserId: existing.userId,
          keyName: existing.name,
        },
      });
      await pruneUserMcpApiKeyHistory(existing.userId, tx);
    }
    return { id: existing.id, keyHash: existing.keyHash };
  });
  invalidateMcpApiKeyCache({ keyId: revoked.id, keyHash: revoked.keyHash });
  return { revoked: true, id: revoked.id };
}
