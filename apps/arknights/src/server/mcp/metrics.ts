import "@tanstack/react-start/server-only";

import { getDatabasePool } from "@riic/platform-server/db";
import {
  isMcpMetricApiName,
  MCP_METRIC_RANGES,
  mcpMetricGlobalLimit,
  type McpMetricApiName,
  type McpMetricRange,
} from "../../mcp-policy.ts";
import { getMcpApiPolicy } from "./config.ts";

export interface McpMinuteMetricRow {
  bucketMinuteMs: number;
  apiName: McpMetricApiName;
  peakConcurrent: number;
  requestCount: number;
  rejectedCount: number;
  errorCount: number;
}

export interface McpMetricSeriesPoint {
  bucketStartedAt: string;
  peakConcurrent: number;
  requestCount: number;
  rejectedCount: number;
  errorCount: number;
}

export interface McpLiveConcurrencyItem {
  apiName: McpMetricApiName;
  activeGlobal: number;
  activeUsers: number;
}

export interface AdminMcpMetricsPayload {
  range: McpMetricRange;
  api: "all" | McpMetricApiName;
  bucketMinutes: number;
  limitReference: number | null;
  summary: {
    maxPeakConcurrent: number;
    totalRequests: number;
    totalRejected: number;
    totalErrors: number;
    currentActiveGlobal: number;
  };
  live: Array<McpLiveConcurrencyItem & { maxConcurrentGlobal: number }>;
  series: McpMetricSeriesPoint[];
}

type PendingMetricsState = {
  buckets: Map<string, McpMinuteMetricRow>;
  flushTimer: ReturnType<typeof setTimeout> | null;
  flushing: boolean;
  lastPruneAt: number;
};

const FLUSH_INTERVAL_MS = 15_000;
const PRUNE_INTERVAL_MS = 6 * 3_600_000;
const MAX_PENDING_BUCKETS = 500;
const RETENTION_DAYS = 35;

const RANGE_CONFIG: Record<McpMetricRange, { bucketMinutes: number; bucketCount: number }> = {
  "1h": { bucketMinutes: 1, bucketCount: 60 },
  "24h": { bucketMinutes: 60, bucketCount: 24 },
  "7d": { bucketMinutes: 360, bucketCount: 28 },
  "30d": { bucketMinutes: 1440, bucketCount: 30 },
};

const metricsGlobal = globalThis as typeof globalThis & { __aicMcpMetrics?: PendingMetricsState };
function getMetricsState(): PendingMetricsState {
  if (!metricsGlobal.__aicMcpMetrics) {
    metricsGlobal.__aicMcpMetrics = {
      buckets: new Map(),
      flushTimer: null,
      flushing: false,
      lastPruneAt: 0,
    };
  }
  return metricsGlobal.__aicMcpMetrics;
}

function floorMinuteMs(nowMs: number): number {
  return Math.floor(nowMs / 60_000) * 60_000;
}

function pendingKey(bucketMinuteMs: number, apiName: McpMetricApiName): string {
  return `${bucketMinuteMs}:${apiName}`;
}

function touchPendingBucket(apiName: McpMetricApiName, nowMs: number): McpMinuteMetricRow {
  const state = getMetricsState();
  const bucketMinuteMs = floorMinuteMs(nowMs);
  const key = pendingKey(bucketMinuteMs, apiName);
  let row = state.buckets.get(key);
  if (!row) {
    if (state.buckets.size >= MAX_PENDING_BUCKETS) {
      const oldestKey = state.buckets.keys().next().value;
      if (oldestKey !== undefined) state.buckets.delete(oldestKey);
    }
    row = {
      bucketMinuteMs,
      apiName,
      peakConcurrent: 0,
      requestCount: 0,
      rejectedCount: 0,
      errorCount: 0,
    };
    state.buckets.set(key, row);
  }
  return row;
}

function scheduleMetricsFlush(): void {
  if (!process.env.DATABASE_URL?.trim()) return;
  const state = getMetricsState();
  if (state.flushTimer) return;
  const timer = setTimeout(() => {
    state.flushTimer = null;
    void flushMcpApiMetrics();
  }, FLUSH_INTERVAL_MS);
  timer.unref?.();
  state.flushTimer = timer;
}

export function recordMcpApiRequestStart(
  apiName: McpMetricApiName,
  activeGlobal: number,
  nowMs = Date.now(),
): void {
  const row = touchPendingBucket(apiName, nowMs);
  row.requestCount += 1;
  if (activeGlobal > row.peakConcurrent) {
    row.peakConcurrent = activeGlobal;
  }
  scheduleMetricsFlush();
}

export function recordMcpApiRejected(apiName: McpMetricApiName, nowMs = Date.now()): void {
  const row = touchPendingBucket(apiName, nowMs);
  row.rejectedCount += 1;
  scheduleMetricsFlush();
}

export function recordMcpApiError(apiName: McpMetricApiName, nowMs = Date.now()): void {
  const row = touchPendingBucket(apiName, nowMs);
  row.errorCount += 1;
  scheduleMetricsFlush();
}

export function getPendingMcpApiMetrics(): McpMinuteMetricRow[] {
  return Array.from(getMetricsState().buckets.values(), (row) => ({ ...row }));
}

export function resetMcpApiMetricsState(): void {
  const state = getMetricsState();
  if (state.flushTimer) {
    clearTimeout(state.flushTimer);
    state.flushTimer = null;
  }
  state.buckets.clear();
  state.flushing = false;
}

export async function flushMcpApiMetrics(): Promise<number> {
  const state = getMetricsState();
  if (state.flushing || state.buckets.size === 0 || !process.env.DATABASE_URL?.trim()) {
    return 0;
  }
  state.flushing = true;
  const batch = Array.from(state.buckets.values());
  state.buckets.clear();

  try {
    const pool = getDatabasePool();
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    for (let i = 0; i < batch.length; i += 1) {
      const row = batch[i]!;
      const base = i * 6;
      valuesSql.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`);
      params.push(
        new Date(row.bucketMinuteMs),
        row.apiName,
        row.peakConcurrent,
        row.requestCount,
        row.rejectedCount,
        row.errorCount,
      );
    }

    await pool.query(
      `INSERT INTO app.mcp_api_metrics (
         bucket_minute, api_name, peak_concurrent, request_count, rejected_count, error_count
       ) VALUES ${valuesSql.join(", ")}
       ON CONFLICT (bucket_minute, api_name) DO UPDATE SET
         peak_concurrent = GREATEST(app.mcp_api_metrics.peak_concurrent, EXCLUDED.peak_concurrent),
         request_count = app.mcp_api_metrics.request_count + EXCLUDED.request_count,
         rejected_count = app.mcp_api_metrics.rejected_count + EXCLUDED.rejected_count,
         error_count = app.mcp_api_metrics.error_count + EXCLUDED.error_count,
         updated_at = now()`,
      params,
    );

    const now = Date.now();
    if (now - state.lastPruneAt >= PRUNE_INTERVAL_MS) {
      state.lastPruneAt = now;
      await pool.query(
        `DELETE FROM app.mcp_api_metrics WHERE bucket_minute < now() - ($1::int * interval '1 day')`,
        [RETENTION_DAYS],
      ).catch(() => undefined);
    }
    return batch.length;
  } catch {
    // Re-queue failed batch safely without crashing API calls or growing unboundedly.
    for (const row of batch) {
      const key = pendingKey(row.bucketMinuteMs, row.apiName);
      const existing = state.buckets.get(key);
      if (existing) {
        existing.peakConcurrent = Math.max(existing.peakConcurrent, row.peakConcurrent);
        existing.requestCount += row.requestCount;
        existing.rejectedCount += row.rejectedCount;
        existing.errorCount += row.errorCount;
      } else if (state.buckets.size < MAX_PENDING_BUCKETS) {
        state.buckets.set(key, row);
      }
    }
    return 0;
  } finally {
    state.flushing = false;
  }
}

export function parseMcpMetricRange(raw: string | null): McpMetricRange {
  return (MCP_METRIC_RANGES as readonly string[]).includes(raw ?? "")
    ? (raw as McpMetricRange)
    : "24h";
}

export function parseMcpMetricApiFilter(raw: string | null): "all" | McpMetricApiName {
  if (!raw || raw === "all") return "all";
  return isMcpMetricApiName(raw) ? raw : "all";
}

/** Pure time-series rollup for admin charts: combines minute buckets and zero-fills the full window. */
export function aggregateMcpMetricsSeries(input: {
  rows: readonly McpMinuteMetricRow[];
  range: McpMetricRange;
  api: "all" | McpMetricApiName;
  nowMs?: number;
}): {
  bucketMinutes: number;
  series: McpMetricSeriesPoint[];
  summary: {
    maxPeakConcurrent: number;
    totalRequests: number;
    totalRejected: number;
    totalErrors: number;
  };
} {
  const { bucketMinutes, bucketCount } = RANGE_CONFIG[input.range];
  const bucketMs = bucketMinutes * 60_000;
  const nowMs = input.nowMs ?? Date.now();
  const endBucketMs = Math.floor(nowMs / bucketMs) * bucketMs;
  const startBucketMs = endBucketMs - (bucketCount - 1) * bucketMs;
  const endWindowExclusiveMs = endBucketMs + bucketMs;

  // 1. Merge duplicate (bucketMinuteMs, apiName) rows (e.g. DB + unflushed in-memory delta).
  const mergedByMinuteAndApi = new Map<string, McpMinuteMetricRow>();
  for (const row of input.rows) {
    if (input.api !== "all" && row.apiName !== input.api) continue;
    if (row.bucketMinuteMs < startBucketMs || row.bucketMinuteMs >= endWindowExclusiveMs) continue;
    const key = pendingKey(row.bucketMinuteMs, row.apiName);
    const prev = mergedByMinuteAndApi.get(key);
    if (prev) {
      prev.peakConcurrent = Math.max(prev.peakConcurrent, row.peakConcurrent);
      prev.requestCount += row.requestCount;
      prev.rejectedCount += row.rejectedCount;
      prev.errorCount += row.errorCount;
    } else {
      mergedByMinuteAndApi.set(key, { ...row });
    }
  }

  // 2. For "all" mode, sum per-API peaks within the same minute first so concurrent load across APIs aggregates cleanly.
  const minutePeakTotals = new Map<number, number>();
  const displayBuckets = new Map<number, {
    peakConcurrent: number;
    requestCount: number;
    rejectedCount: number;
    errorCount: number;
  }>();

  for (const row of mergedByMinuteAndApi.values()) {
    const slotMs = Math.floor(row.bucketMinuteMs / bucketMs) * bucketMs;
    let slot = displayBuckets.get(slotMs);
    if (!slot) {
      slot = { peakConcurrent: 0, requestCount: 0, rejectedCount: 0, errorCount: 0 };
      displayBuckets.set(slotMs, slot);
    }
    slot.requestCount += row.requestCount;
    slot.rejectedCount += row.rejectedCount;
    slot.errorCount += row.errorCount;

    if (input.api === "all") {
      const nextMinutePeak = (minutePeakTotals.get(row.bucketMinuteMs) ?? 0) + row.peakConcurrent;
      minutePeakTotals.set(row.bucketMinuteMs, nextMinutePeak);
      if (nextMinutePeak > slot.peakConcurrent) {
        slot.peakConcurrent = nextMinutePeak;
      }
    } else if (row.peakConcurrent > slot.peakConcurrent) {
      slot.peakConcurrent = row.peakConcurrent;
    }
  }

  // 3. Emit dense zero-filled time series.
  const series: McpMetricSeriesPoint[] = [];
  let maxPeakConcurrent = 0;
  let totalRequests = 0;
  let totalRejected = 0;
  let totalErrors = 0;

  for (let i = 0; i < bucketCount; i += 1) {
    const slotMs = startBucketMs + i * bucketMs;
    const slot = displayBuckets.get(slotMs);
    const point: McpMetricSeriesPoint = {
      bucketStartedAt: new Date(slotMs).toISOString(),
      peakConcurrent: slot?.peakConcurrent ?? 0,
      requestCount: slot?.requestCount ?? 0,
      rejectedCount: slot?.rejectedCount ?? 0,
      errorCount: slot?.errorCount ?? 0,
    };
    series.push(point);
    if (point.peakConcurrent > maxPeakConcurrent) maxPeakConcurrent = point.peakConcurrent;
    totalRequests += point.requestCount;
    totalRejected += point.rejectedCount;
    totalErrors += point.errorCount;
  }

  return {
    bucketMinutes,
    series,
    summary: {
      maxPeakConcurrent,
      totalRequests,
      totalRejected,
      totalErrors,
    },
  };
}

export async function getAdminMcpMetrics(
  params: URLSearchParams,
  liveSnapshot: readonly McpLiveConcurrencyItem[],
): Promise<AdminMcpMetricsPayload> {
  const range = parseMcpMetricRange(params.get("range"));
  const api = parseMcpMetricApiFilter(params.get("api"));
  const { bucketMinutes, bucketCount } = RANGE_CONFIG[range];
  const nowMs = Date.now();
  const bucketMs = bucketMinutes * 60_000;
  const endBucketMs = Math.floor(nowMs / bucketMs) * bucketMs;
  const since = new Date(endBucketMs - (bucketCount - 1) * bucketMs);

  const [{ policy }, dbResult] = await Promise.all([
    getMcpApiPolicy({ forceRefresh: false }),
    (async () => {
      const pool = getDatabasePool();
      const query = api === "all"
        ? await pool.query<{
            bucket_minute: Date;
            api_name: string;
            peak_concurrent: number;
            request_count: number;
            rejected_count: number;
            error_count: number;
          }>(
            `SELECT bucket_minute, api_name, peak_concurrent, request_count, rejected_count, error_count
             FROM app.mcp_api_metrics
             WHERE bucket_minute >= $1
             ORDER BY bucket_minute ASC`,
            [since],
          )
        : await pool.query<{
            bucket_minute: Date;
            api_name: string;
            peak_concurrent: number;
            request_count: number;
            rejected_count: number;
            error_count: number;
          }>(
            `SELECT bucket_minute, api_name, peak_concurrent, request_count, rejected_count, error_count
             FROM app.mcp_api_metrics
             WHERE bucket_minute >= $1 AND api_name = $2
             ORDER BY bucket_minute ASC`,
            [since, api],
          );
      return query.rows;
    })(),
  ]);

  const combinedRows: McpMinuteMetricRow[] = [];
  for (const row of dbResult) {
    if (!isMcpMetricApiName(row.api_name)) continue;
    combinedRows.push({
      bucketMinuteMs: floorMinuteMs(new Date(row.bucket_minute).getTime()),
      apiName: row.api_name,
      peakConcurrent: Number(row.peak_concurrent ?? 0),
      requestCount: Number(row.request_count ?? 0),
      rejectedCount: Number(row.rejected_count ?? 0),
      errorCount: Number(row.error_count ?? 0),
    });
  }
  for (const pending of getPendingMcpApiMetrics()) {
    if (pending.bucketMinuteMs >= since.getTime() && (api === "all" || pending.apiName === api)) {
      combinedRows.push(pending);
    }
  }

  const aggregated = aggregateMcpMetricsSeries({ rows: combinedRows, range, api, nowMs });

  const live = liveSnapshot
    .filter((item) => api === "all" || item.apiName === api)
    .map((item) => ({
      ...item,
      maxConcurrentGlobal: mcpMetricGlobalLimit(policy, item.apiName),
    }))
    .sort((a, b) => b.activeGlobal - a.activeGlobal || a.apiName.localeCompare(b.apiName));

  const currentActiveGlobal = live.reduce((sum, item) => sum + item.activeGlobal, 0);

  return {
    range,
    api,
    bucketMinutes: aggregated.bucketMinutes,
    limitReference: api === "all" ? null : mcpMetricGlobalLimit(policy, api),
    summary: {
      ...aggregated.summary,
      currentActiveGlobal,
    },
    live,
    series: aggregated.series,
  };
}
