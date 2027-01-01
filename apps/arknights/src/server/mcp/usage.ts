import "@tanstack/react-start/server-only";

import { PublicApiError } from "@riic/platform-server/api-contract";
import { getDatabasePool } from "@riic/platform-server/db";
import { isMcpToolName, MCP_TOOL_CATALOG_BY_NAME, type McpToolName } from "../../mcp-policy.ts";
import { getWallet, type BillingWalletView } from "../billing/service.ts";

export const API_USAGE_RANGES = ["today", "yesterday", "7d", "30d", "this_month", "last_month", "custom"] as const;
export type ApiUsageRange = (typeof API_USAGE_RANGES)[number];
export type ApiUsageGranularity = "hour" | "day";

export const API_USAGE_OTHER_KEY = "__other__";
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
const MAX_CUSTOM_SPAN_DAYS = 366;
const MAX_STACKED_SERIES = 6;
const YMD_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function roundPoints4(value: number): number {
  return Math.round((value + Number.EPSILON) * 10_000) / 10_000;
}

export function parseApiUsageRange(raw: string | null | undefined, fallback: ApiUsageRange = "30d"): ApiUsageRange {
  if (raw && (API_USAGE_RANGES as readonly string[]).includes(raw)) {
    return raw as ApiUsageRange;
  }
  return fallback;
}

function formatUtcYmd(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseStrictYmdToUtcMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = YMD_PATTERN.exec(value.trim());
  if (!match) return null;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    return null;
  }
  return utcMs;
}

export interface ShanghaiUsageWindow {
  range: ApiUsageRange;
  granularity: ApiUsageGranularity;
  from: Date;
  to: Date;
  startDate: string;
  endDate: string;
  days: string[];
}

/**
 * Resolve calendar window in GMT+8 (Asia/Shanghai) with exact zero-fill bucket labels.
 * Single-day windows (today, yesterday, or 1-day custom) use 24 hourly buckets ("YYYY-MM-DD HH:00");
 * multi-day windows use daily buckets ("YYYY-MM-DD").
 */
export function resolveShanghaiDayWindow(
  range: ApiUsageRange,
  now = new Date(),
  custom?: { startDate?: string | null; endDate?: string | null },
): ShanghaiUsageWindow {
  const shanghaiNow = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  const year = shanghaiNow.getUTCFullYear();
  const month = shanghaiNow.getUTCMonth();
  const date = shanghaiNow.getUTCDate();
  const startOfTodayShUtcMs = Date.UTC(year, month, date);

  let startShUtcMs: number;
  let endShUtcMs: number; // exclusive

  if (range === "today") {
    startShUtcMs = startOfTodayShUtcMs;
    endShUtcMs = startOfTodayShUtcMs + DAY_MS;
  } else if (range === "yesterday") {
    startShUtcMs = startOfTodayShUtcMs - DAY_MS;
    endShUtcMs = startOfTodayShUtcMs;
  } else if (range === "7d") {
    startShUtcMs = startOfTodayShUtcMs - 6 * DAY_MS;
    endShUtcMs = startOfTodayShUtcMs + DAY_MS;
  } else if (range === "30d") {
    startShUtcMs = startOfTodayShUtcMs - 29 * DAY_MS;
    endShUtcMs = startOfTodayShUtcMs + DAY_MS;
  } else if (range === "this_month") {
    startShUtcMs = Date.UTC(year, month, 1);
    endShUtcMs = Date.UTC(year, month + 1, 1);
  } else if (range === "last_month") {
    startShUtcMs = Date.UTC(year, month - 1, 1);
    endShUtcMs = Date.UTC(year, month, 1);
  } else {
    const startMs = parseStrictYmdToUtcMs(custom?.startDate);
    const endMs = parseStrictYmdToUtcMs(custom?.endDate);
    if (startMs === null || endMs === null) {
      throw new PublicApiError("AIC-REQ-1001", { message: "自定义时间维度需要有效的开始和结束日期（YYYY-MM-DD）。" });
    }
    if (startMs > endMs) {
      throw new PublicApiError("AIC-REQ-1001", { message: "自定义开始日期不能晚于结束日期。" });
    }
    const spanDays = Math.round((endMs - startMs) / DAY_MS) + 1;
    if (spanDays > MAX_CUSTOM_SPAN_DAYS) {
      throw new PublicApiError("AIC-REQ-1001", { message: `自定义时间范围不能超过 ${MAX_CUSTOM_SPAN_DAYS} 天。` });
    }
    startShUtcMs = startMs;
    endShUtcMs = endMs + DAY_MS;
  }

  const dayCount = Math.max(1, Math.round((endShUtcMs - startShUtcMs) / DAY_MS));
  const startDate = formatUtcYmd(startShUtcMs);
  const endDate = formatUtcYmd(endShUtcMs - DAY_MS);
  const granularity: ApiUsageGranularity = dayCount === 1 ? "hour" : "day";

  const days: string[] = [];
  if (granularity === "hour") {
    for (let hour = 0; hour < 24; hour += 1) {
      days.push(`${startDate} ${String(hour).padStart(2, "0")}:00`);
    }
  } else {
    for (let cursor = startShUtcMs; cursor < endShUtcMs; cursor += DAY_MS) {
      days.push(formatUtcYmd(cursor));
    }
  }

  return {
    range,
    granularity,
    from: new Date(startShUtcMs - SHANGHAI_OFFSET_MS),
    to: new Date(endShUtcMs - SHANGHAI_OFFSET_MS),
    startDate,
    endDate,
    days,
  };
}

export interface RawApiUsageBucketRow {
  day: string;
  toolName: string;
  apiKeyId: string;
  apiKeyName: string | null;
  apiKeyPrefix: string | null;
  keyDeleted: boolean;
  calls: number;
  paidCalls: number;
  freeCalls: number;
  points: number;
}

export interface ApiUsageSeriesMeta {
  id: string;
  label: string;
  subLabel?: string | null;
}

export interface ApiUsageToolBreakdown {
  toolName: string;
  titleZh: string;
  titleEn: string;
  calls: number;
  paidCalls: number;
  freeCalls: number;
  points: number;
}

export interface ApiUsageKeyBreakdown {
  keyId: string;
  name: string;
  keyPrefix: string | null;
  deleted: boolean;
  calls: number;
  paidCalls: number;
  freeCalls: number;
  points: number;
}

export interface AggregatedApiUsage {
  summary: {
    totalPoints: number;
    totalCalls: number;
    paidCalls: number;
    freeCalls: number;
  };
  byTool: ApiUsageToolBreakdown[];
  byKey: ApiUsageKeyBreakdown[];
  dailyByTool: {
    series: ApiUsageSeriesMeta[];
    points: Array<Record<string, string | number>>;
    calls: Array<Record<string, string | number>>;
  };
  dailyByKey: {
    series: ApiUsageSeriesMeta[];
    points: Array<Record<string, string | number>>;
    calls: Array<Record<string, string | number>>;
  };
}

function toolDisplayTitles(toolName: string): { titleZh: string; titleEn: string } {
  if (isMcpToolName(toolName)) {
    const meta = MCP_TOOL_CATALOG_BY_NAME[toolName as McpToolName];
    return { titleZh: meta.titleZh, titleEn: meta.titleEn };
  }
  return { titleZh: toolName, titleEn: toolName };
}

/**
 * Pure aggregation: turns daily (day, tool, key) rows into zero-filled stacked chart
 * series (top N + __other__) and sorted breakdowns by tool and API key.
 */
export function aggregateApiUsageRows(input: {
  rows: ReadonlyArray<RawApiUsageBucketRow>;
  days: ReadonlyArray<string>;
  maxSeries?: number;
}): AggregatedApiUsage {
  const maxSeries = input.maxSeries ?? MAX_STACKED_SERIES;
  let totalPoints = 0;
  let totalCalls = 0;
  let paidCalls = 0;
  let freeCalls = 0;

  const toolTotals = new Map<string, ApiUsageToolBreakdown>();
  const keyTotals = new Map<string, ApiUsageKeyBreakdown>();

  for (const row of input.rows) {
    const pts = roundPoints4(Number(row.points) || 0);
    const calls = Math.max(0, Math.trunc(Number(row.calls) || 0));
    const paid = Math.max(0, Math.trunc(Number(row.paidCalls) || 0));
    const free = Math.max(0, Math.trunc(Number(row.freeCalls) || 0));

    totalPoints = roundPoints4(totalPoints + pts);
    totalCalls += calls;
    paidCalls += paid;
    freeCalls += free;

    const existingTool = toolTotals.get(row.toolName);
    if (existingTool) {
      existingTool.calls += calls;
      existingTool.paidCalls += paid;
      existingTool.freeCalls += free;
      existingTool.points = roundPoints4(existingTool.points + pts);
    } else {
      const titles = toolDisplayTitles(row.toolName);
      toolTotals.set(row.toolName, {
        toolName: row.toolName,
        titleZh: titles.titleZh,
        titleEn: titles.titleEn,
        calls,
        paidCalls: paid,
        freeCalls: free,
        points: pts,
      });
    }

    const keyId = row.apiKeyId || "__unknown__";
    const existingKey = keyTotals.get(keyId);
    if (existingKey) {
      existingKey.calls += calls;
      existingKey.paidCalls += paid;
      existingKey.freeCalls += free;
      existingKey.points = roundPoints4(existingKey.points + pts);
      if (!existingKey.name && row.apiKeyName) existingKey.name = row.apiKeyName;
      if (!existingKey.keyPrefix && row.apiKeyPrefix) existingKey.keyPrefix = row.apiKeyPrefix;
    } else {
      keyTotals.set(keyId, {
        keyId,
        name: row.apiKeyName?.trim() || (keyId === "__unknown__" ? "API" : keyId.slice(0, 8)),
        keyPrefix: row.apiKeyPrefix ?? null,
        deleted: row.keyDeleted,
        calls,
        paidCalls: paid,
        freeCalls: free,
        points: pts,
      });
    }
  }

  const byTool = [...toolTotals.values()].sort(
    (a, b) => b.points - a.points || b.calls - a.calls || a.toolName.localeCompare(b.toolName),
  );
  const byKey = [...keyTotals.values()].sort(
    (a, b) => b.points - a.points || b.calls - a.calls || a.name.localeCompare(b.name),
  );

  function buildStacked(
    orderedIds: ApiUsageSeriesMeta[],
    getId: (row: RawApiUsageBucketRow) => string,
  ) {
    const hasOther = orderedIds.length > maxSeries;
    const topSeries = hasOther
      ? [...orderedIds.slice(0, maxSeries), { id: API_USAGE_OTHER_KEY, label: API_USAGE_OTHER_KEY }]
      : orderedIds;
    const topIdSet = new Set(orderedIds.slice(0, maxSeries).map((item) => item.id));

    const pointsByDay = new Map<string, Record<string, string | number>>();
    const callsByDay = new Map<string, Record<string, string | number>>();

    for (const day of input.days) {
      const pRow: Record<string, string | number> = { day, total: 0 };
      const cRow: Record<string, string | number> = { day, total: 0 };
      for (const s of topSeries) {
        pRow[s.id] = 0;
        cRow[s.id] = 0;
      }
      pointsByDay.set(day, pRow);
      callsByDay.set(day, cRow);
    }

    for (const row of input.rows) {
      const pRow = pointsByDay.get(row.day);
      const cRow = callsByDay.get(row.day);
      if (!pRow || !cRow) continue;
      const rawId = getId(row);
      const bucketId = topIdSet.has(rawId) ? rawId : API_USAGE_OTHER_KEY;
      if (!(bucketId in pRow)) continue;
      const pts = roundPoints4(Number(row.points) || 0);
      const calls = Math.max(0, Math.trunc(Number(row.calls) || 0));
      pRow[bucketId] = roundPoints4(Number(pRow[bucketId]) + pts);
      pRow.total = roundPoints4(Number(pRow.total) + pts);
      cRow[bucketId] = Number(cRow[bucketId]) + calls;
      cRow.total = Number(cRow.total) + calls;
    }

    return {
      series: topSeries,
      points: input.days.map((day) => pointsByDay.get(day)!),
      calls: input.days.map((day) => callsByDay.get(day)!),
    };
  }

  const dailyByTool = buildStacked(
    byTool.map((item) => ({ id: item.toolName, label: item.titleZh, subLabel: item.titleEn })),
    (row) => row.toolName,
  );
  const dailyByKey = buildStacked(
    byKey.map((item) => ({
      id: item.keyId,
      label: item.name,
      subLabel: item.keyPrefix ? `${item.keyPrefix}…` : null,
    })),
    (row) => row.apiKeyId || "__unknown__",
  );

  return {
    summary: { totalPoints, totalCalls, paidCalls, freeCalls },
    byTool,
    byKey,
    dailyByTool,
    dailyByKey,
  };
}

export interface UserApiUsageKeyOption {
  id: string;
  name: string;
  keyPrefix: string | null;
  deleted: boolean;
}

export interface UserApiUsageResponse {
  range: ApiUsageRange;
  granularity: ApiUsageGranularity;
  startDate: string;
  endDate: string;
  from: string;
  to: string;
  toolFilter: string;
  keyFilter: string;
  wallet: BillingWalletView;
  lifetime: {
    totalPoints: number;
    totalCalls: number;
    paidCalls: number;
    freeCalls: number;
  };
  availableKeys: UserApiUsageKeyOption[];
  summary: AggregatedApiUsage["summary"];
  byTool: ApiUsageToolBreakdown[];
  byKey: ApiUsageKeyBreakdown[];
  dailyByTool: AggregatedApiUsage["dailyByTool"];
  dailyByKey: AggregatedApiUsage["dailyByKey"];
}

export async function getUserApiUsage(
  userId: string,
  params: URLSearchParams,
): Promise<UserApiUsageResponse> {
  const range = parseApiUsageRange(params.get("range"), "30d");
  const rawTool = (params.get("tool") ?? "").trim();
  const toolFilter = rawTool && isMcpToolName(rawTool) ? rawTool : "";
  const rawKey = (params.get("keyId") ?? "").trim();
  const keyFilter = /^[0-9a-f-]{36}$/i.test(rawKey) ? rawKey : "";
  const window = resolveShanghaiDayWindow(range, new Date(), {
    startDate: params.get("startDate"),
    endDate: params.get("endDate"),
  });
  const { from, to, days, granularity, startDate, endDate } = window;
  const bucketExpr = granularity === "hour"
    ? `to_char(u.created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:00')`
    : `to_char(u.created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD')`;

  const pool = getDatabasePool();
  const [wallet, lifetimeQuery, activeKeysQuery, usedKeysQuery, rowsQuery] = await Promise.all([
    getWallet(userId),
    pool.query<{ total_points: string; total_calls: number; paid_calls: number; free_calls: number }>(
      `SELECT
        coalesce(sum(points), 0)::text AS total_points,
        count(*)::int AS total_calls,
        count(*) FILTER (WHERE points > 0)::int AS paid_calls,
        count(*) FILTER (WHERE points = 0)::int AS free_calls
       FROM app.agent_usage
       WHERE user_id = $1
         AND status = 'completed'
         AND metadata->>'channel' IN ('api', 'mcp')`,
      [userId],
    ),
    pool.query<{ id: string; name: string; key_prefix: string }>(
      `SELECT id, name, key_prefix
       FROM app.mcp_api_key
       WHERE user_id = $1 AND status = 'active'
       ORDER BY created_at DESC`,
      [userId],
    ),
    pool.query<{
      api_key_id: string;
      key_name: string | null;
      key_prefix: string | null;
      key_status: string | null;
    }>(
      `SELECT DISTINCT ON (u.metadata->>'apiKeyId')
        u.metadata->>'apiKeyId' AS api_key_id,
        coalesce(k.name, u.metadata->>'apiKeyName') AS key_name,
        coalesce(k.key_prefix, u.metadata->>'apiKeyPrefix') AS key_prefix,
        k.status AS key_status
       FROM app.agent_usage u
       LEFT JOIN app.mcp_api_key k ON k.id = u.metadata->>'apiKeyId'
       WHERE u.user_id = $1
         AND u.status = 'completed'
         AND u.metadata->>'channel' IN ('api', 'mcp')
         AND u.metadata->>'apiKeyId' IS NOT NULL
         AND u.created_at >= $2
         AND u.created_at < $3
       ORDER BY u.metadata->>'apiKeyId', u.created_at DESC`,
      [userId, from, to],
    ),
    pool.query<{
      day: string;
      tool_name: string;
      api_key_id: string;
      key_name: string | null;
      key_prefix: string | null;
      key_deleted: boolean;
      calls: number;
      paid_calls: number;
      free_calls: number;
      points: string;
    }>(
      `SELECT
        ${bucketExpr} AS day,
        u.tool_name,
        coalesce(u.metadata->>'apiKeyId', '__unknown__') AS api_key_id,
        max(coalesce(k.name, u.metadata->>'apiKeyName')) AS key_name,
        max(coalesce(k.key_prefix, u.metadata->>'apiKeyPrefix')) AS key_prefix,
        bool_and(k.id IS NULL OR k.status = 'revoked') AS key_deleted,
        count(*)::int AS calls,
        count(*) FILTER (WHERE u.points > 0)::int AS paid_calls,
        count(*) FILTER (WHERE u.points = 0)::int AS free_calls,
        coalesce(sum(u.points), 0)::text AS points
       FROM app.agent_usage u
       LEFT JOIN app.mcp_api_key k ON k.id = u.metadata->>'apiKeyId'
       WHERE u.user_id = $1
         AND u.status = 'completed'
         AND u.metadata->>'channel' IN ('api', 'mcp')
         AND u.created_at >= $2
         AND u.created_at < $3
         AND ($4 = '' OR u.tool_name = $4)
         AND ($5 = '' OR u.metadata->>'apiKeyId' = $5)
       GROUP BY 1, 2, 3
       ORDER BY 1 ASC`,
      [userId, from, to, toolFilter, keyFilter],
    ),
  ]);

  const keyOptionMap = new Map<string, UserApiUsageKeyOption>();
  for (const row of activeKeysQuery.rows) {
    keyOptionMap.set(row.id, {
      id: row.id,
      name: row.name,
      keyPrefix: row.key_prefix,
      deleted: false,
    });
  }
  for (const row of usedKeysQuery.rows) {
    if (!row.api_key_id || keyOptionMap.has(row.api_key_id)) continue;
    keyOptionMap.set(row.api_key_id, {
      id: row.api_key_id,
      name: row.key_name?.trim() || row.api_key_id.slice(0, 8),
      keyPrefix: row.key_prefix ?? null,
      deleted: row.key_status !== "active",
    });
  }

  const aggregated = aggregateApiUsageRows({
    days,
    rows: rowsQuery.rows.map((row) => ({
      day: row.day,
      toolName: row.tool_name,
      apiKeyId: row.api_key_id,
      apiKeyName: row.key_name,
      apiKeyPrefix: row.key_prefix,
      keyDeleted: Boolean(row.key_deleted),
      calls: Number(row.calls ?? 0),
      paidCalls: Number(row.paid_calls ?? 0),
      freeCalls: Number(row.free_calls ?? 0),
      points: Number(row.points ?? 0),
    })),
  });

  const life = lifetimeQuery.rows[0];
  return {
    range,
    granularity,
    startDate,
    endDate,
    from: from.toISOString(),
    to: to.toISOString(),
    toolFilter,
    keyFilter,
    wallet,
    lifetime: {
      totalPoints: roundPoints4(Number(life?.total_points ?? 0)),
      totalCalls: Number(life?.total_calls ?? 0),
      paidCalls: Number(life?.paid_calls ?? 0),
      freeCalls: Number(life?.free_calls ?? 0),
    },
    availableKeys: [...keyOptionMap.values()],
    ...aggregated,
  };
}

export interface AdminApiUsageConsumer {
  userId: string;
  userName: string | null;
  userEmail: string | null;
  calls: number;
  paidCalls: number;
  freeCalls: number;
  points: number;
}

export interface AdminApiUsageResponse {
  range: ApiUsageRange;
  granularity: ApiUsageGranularity;
  startDate: string;
  endDate: string;
  from: string;
  to: string;
  toolFilter: string;
  q: string;
  lifetime: {
    totalPoints: number;
    totalCalls: number;
    paidCalls: number;
    freeCalls: number;
  };
  summary: {
    totalPoints: number;
    totalCalls: number;
    paidCalls: number;
    freeCalls: number;
    activeUsers: number;
  };
  dailyByTool: AggregatedApiUsage["dailyByTool"];
  byTool: ApiUsageToolBreakdown[];
  topUsers: AdminApiUsageConsumer[];
}

export async function getAdminApiUsage(params: URLSearchParams): Promise<AdminApiUsageResponse> {
  const range = parseApiUsageRange(params.get("range"), "30d");
  const rawTool = (params.get("tool") ?? "").trim();
  const toolFilter = rawTool && isMcpToolName(rawTool) ? rawTool : "";
  const q = (params.get("q") ?? "").trim().slice(0, 120);
  const window = resolveShanghaiDayWindow(range, new Date(), {
    startDate: params.get("startDate"),
    endDate: params.get("endDate"),
  });
  const { from, to, days, granularity, startDate, endDate } = window;
  const bucketExpr = granularity === "hour"
    ? `to_char(u.created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:00')`
    : `to_char(u.created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD')`;

  const pool = getDatabasePool();
  const [lifetimeQuery, rowsQuery, usersQuery, activeUsersQuery] = await Promise.all([
    pool.query<{ total_points: string; total_calls: number; paid_calls: number; free_calls: number }>(
      `SELECT
        coalesce(sum(points), 0)::text AS total_points,
        count(*)::int AS total_calls,
        count(*) FILTER (WHERE points > 0)::int AS paid_calls,
        count(*) FILTER (WHERE points = 0)::int AS free_calls
       FROM app.agent_usage
       WHERE status = 'completed'
         AND metadata->>'channel' IN ('api', 'mcp')`,
    ),
    pool.query<{
      day: string;
      tool_name: string;
      calls: number;
      paid_calls: number;
      free_calls: number;
      points: string;
    }>(
      `SELECT
        ${bucketExpr} AS day,
        u.tool_name,
        count(*)::int AS calls,
        count(*) FILTER (WHERE u.points > 0)::int AS paid_calls,
        count(*) FILTER (WHERE u.points = 0)::int AS free_calls,
        coalesce(sum(u.points), 0)::text AS points
       FROM app.agent_usage u
       LEFT JOIN public."user" acc ON acc.id = u.user_id
       WHERE u.status = 'completed'
         AND u.metadata->>'channel' IN ('api', 'mcp')
         AND u.created_at >= $1
         AND u.created_at < $2
         AND ($3 = '' OR u.tool_name = $3)
         AND ($4 = '' OR concat_ws(' ', u.user_id, acc.name, acc.email, u.metadata->>'apiKeyId', u.metadata->>'apiKeyName') ILIKE '%' || $4 || '%')
       GROUP BY 1, 2
       ORDER BY 1 ASC`,
      [from, to, toolFilter, q],
    ),
    pool.query<{
      user_id: string;
      user_name: string | null;
      user_email: string | null;
      calls: number;
      paid_calls: number;
      free_calls: number;
      points: string;
    }>(
      `SELECT
        u.user_id,
        acc.name AS user_name,
        acc.email AS user_email,
        count(*)::int AS calls,
        count(*) FILTER (WHERE u.points > 0)::int AS paid_calls,
        count(*) FILTER (WHERE u.points = 0)::int AS free_calls,
        coalesce(sum(u.points), 0)::text AS points
       FROM app.agent_usage u
       LEFT JOIN public."user" acc ON acc.id = u.user_id
       WHERE u.status = 'completed'
         AND u.metadata->>'channel' IN ('api', 'mcp')
         AND u.created_at >= $1
         AND u.created_at < $2
         AND ($3 = '' OR u.tool_name = $3)
         AND ($4 = '' OR concat_ws(' ', u.user_id, acc.name, acc.email, u.metadata->>'apiKeyId', u.metadata->>'apiKeyName') ILIKE '%' || $4 || '%')
       GROUP BY u.user_id, acc.name, acc.email
       ORDER BY sum(u.points) DESC, count(*) DESC
       LIMIT 10`,
      [from, to, toolFilter, q],
    ),
    pool.query<{ active_users: number }>(
      `SELECT count(DISTINCT u.user_id)::int AS active_users
       FROM app.agent_usage u
       LEFT JOIN public."user" acc ON acc.id = u.user_id
       WHERE u.status = 'completed'
         AND u.metadata->>'channel' IN ('api', 'mcp')
         AND u.created_at >= $1
         AND u.created_at < $2
         AND ($3 = '' OR u.tool_name = $3)
         AND ($4 = '' OR concat_ws(' ', u.user_id, acc.name, acc.email, u.metadata->>'apiKeyId', u.metadata->>'apiKeyName') ILIKE '%' || $4 || '%')`,
      [from, to, toolFilter, q],
    ),
  ]);

  const aggregated = aggregateApiUsageRows({
    days,
    rows: rowsQuery.rows.map((row) => ({
      day: row.day,
      toolName: row.tool_name,
      apiKeyId: "__all__",
      apiKeyName: null,
      apiKeyPrefix: null,
      keyDeleted: false,
      calls: Number(row.calls ?? 0),
      paidCalls: Number(row.paid_calls ?? 0),
      freeCalls: Number(row.free_calls ?? 0),
      points: Number(row.points ?? 0),
    })),
  });

  const life = lifetimeQuery.rows[0];
  return {
    range,
    granularity,
    startDate,
    endDate,
    from: from.toISOString(),
    to: to.toISOString(),
    toolFilter,
    q,
    lifetime: {
      totalPoints: roundPoints4(Number(life?.total_points ?? 0)),
      totalCalls: Number(life?.total_calls ?? 0),
      paidCalls: Number(life?.paid_calls ?? 0),
      freeCalls: Number(life?.free_calls ?? 0),
    },
    summary: {
      ...aggregated.summary,
      activeUsers: Number(activeUsersQuery.rows[0]?.active_users ?? 0),
    },
    dailyByTool: aggregated.dailyByTool,
    byTool: aggregated.byTool,
    topUsers: usersQuery.rows.map((row) => ({
      userId: row.user_id,
      userName: row.user_name,
      userEmail: row.user_email,
      calls: Number(row.calls ?? 0),
      paidCalls: Number(row.paid_calls ?? 0),
      freeCalls: Number(row.free_calls ?? 0),
      points: roundPoints4(Number(row.points ?? 0)),
    })),
  };
}
