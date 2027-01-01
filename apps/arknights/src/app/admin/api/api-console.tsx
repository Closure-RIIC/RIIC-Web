"use client";

import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import type AdminApiMessages from "../../../../messages/zh-CN/Admin_api_console.json";
const text = createLocalizer<typeof AdminApiMessages>("Admin_api_console");

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ClientOnly } from "@tanstack/react-router";
import { Calendar } from "lucide-react";
import { useLocale } from "use-intl";
import { formatPoints } from "@/billing-points";
import type { ApiUsageRange, ApiUsageSeriesMeta, ApiUsageToolBreakdown } from "@/components/api-keys/api-keys-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { lazyWithMessages } from "@/i18n/features-client";
import {
  applyMcpPolicyBatchPatch,
  MCP_ENDPOINT_CATALOG,
  MCP_ENDPOINT_NAMES,
  mcpEndpointMetricName,
  MCP_TOOL_CATALOG,
  MCP_TOOL_NAMES,
  type McpAccessMode,
  type McpApiPolicy,
  type McpBatchPatchInput,
  type McpConcurrencyLimitConfig,
  type McpEndpointName,
  type McpMetricApiName,
  type McpMetricRange,
  type McpToolName,
} from "@/mcp-policy";
import { useAdminRequest } from "../admin-context";
import type { AdminMcpChartPoint } from "./api-metrics-chart";

const LazyMetricsChart = lazyWithMessages(
  () => import("./api-metrics-chart").then((module) => ({ default: module.AdminApiMetricsChart })),
  "apps/arknights/src/app/admin/api/api-metrics-chart.tsx",
);

const LazyPointsUsageChart = lazy(() =>
  import("@/components/api-keys/ApiUsageStackedBarChart").then((module) => ({
    default: module.ApiUsageStackedBarChart,
  })),
);

type AdminUsageResponse = {
  range: ApiUsageRange;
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
  dailyByTool: {
    series: ApiUsageSeriesMeta[];
    points: Array<Record<string, string | number>>;
    calls: Array<Record<string, string | number>>;
  };
  byTool: ApiUsageToolBreakdown[];
  topUsers: Array<{
    userId: string;
    userName: string | null;
    userEmail: string | null;
    calls: number;
    paidCalls: number;
    freeCalls: number;
    points: number;
  }>;
};

type MetricsResponse = {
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
  live: Array<{
    apiName: McpMetricApiName;
    activeGlobal: number;
    activeUsers: number;
    maxConcurrentGlobal: number;
  }>;
  series: AdminMcpChartPoint[];
};

type OverviewResponse = {
  policy: McpApiPolicy;
  defaults: McpApiPolicy;
  source: "database" | "default";
  updatedAt: string | null;
  stats: {
    days: number;
    activeKeys: number;
    completedCalls: number;
    failedCalls: number;
    chargedPoints: number;
    byTool: Array<{ toolName: string; totalCalls: number; completedCalls: number; failedCalls: number; chargedPoints: number }>;
  };
  keys: Array<{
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
  }>;
  recentAudit: Array<{
    id: string;
    action: string;
    target: string;
    reason: string;
    actorId: string | null;
    actorEmail: string | null;
    createdAt: string;
  }>;
};

type BatchFormState = {
  status: "" | "enable" | "disable";
  points: string;
  maxConcurrentPerUser: string;
  maxConcurrentGlobal: string;
  rateLimitCount: string;
  rateLimitWindowSeconds: string;
};

const EMPTY_BATCH_FORM: BatchFormState = {
  status: "",
  points: "",
  maxConcurrentPerUser: "",
  maxConcurrentGlobal: "",
  rateLimitCount: "",
  rateLimitWindowSeconds: "",
};

function defaultShanghaiCustomDates(): { startDate: string; endDate: string } {
  const shNow = new Date(Date.now() + 8 * 3_600_000);
  const fmt = (d: Date) =>
    `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  return {
    startDate: fmt(new Date(shNow.getTime() - 6 * 86_400_000)),
    endDate: fmt(shNow),
  };
}

function formatDateTime(iso: string | null, locale: string, fallback: string): string {
  if (!iso) return fallback;
  const parsed = new Date(iso);
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString(locale) : fallback;
}

function formatWindowReadable(seconds: number, locale: Parameters<typeof text.text>[0]): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds % 86_400 === 0) return text.text(locale, "windowUnitDay", { value: seconds / 86_400 });
  if (seconds % 3_600 === 0) return text.text(locale, "windowUnitHour", { value: seconds / 3_600 });
  if (seconds % 60 === 0) return text.text(locale, "windowUnitMin", { value: seconds / 60 });
  return null;
}

function parseOptionalInt(raw: string): number | undefined | null {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseOptionalNumber(raw: string): number | undefined | null {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function AdminApiConsole() {
  const locale = useLocale();
  const request = useAdminRequest();
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [draft, setDraft] = useState<McpApiPolicy | null>(null);
  const [days, setDays] = useState<1 | 7 | 30>(7);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"" | "active" | "revoked">("");
  const [reason, setReason] = useState("");
  const [revokeReasons, setRevokeReasons] = useState<Record<string, string>>({});
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selectedTools, setSelectedTools] = useState<Set<McpToolName>>(() => new Set());
  const [selectedEndpoints, setSelectedEndpoints] = useState<Set<McpEndpointName>>(() => new Set());
  const [batchForm, setBatchForm] = useState<BatchFormState>(EMPTY_BATCH_FORM);
  const [metricsRange, setMetricsRange] = useState<McpMetricRange>("24h");
  const [metricsApi, setMetricsApi] = useState<"all" | McpMetricApiName>("all");
  const [metricsData, setMetricsData] = useState<MetricsResponse | null>(null);
  const [metricsLoading, setMetricsLoading] = useState(true);
  const [metricsError, setMetricsError] = useState("");
  const [showPeak, setShowPeak] = useState(true);
  const [showRequests, setShowRequests] = useState(true);
  const [showRejected, setShowRejected] = useState(true);
  const [usageRange, setUsageRange] = useState<ApiUsageRange>("30d");
  const [usageCustomDates, setUsageCustomDates] = useState<{ startDate: string; endDate: string }>(() => defaultShanghaiCustomDates());
  const [usageTool, setUsageTool] = useState("");
  const [usageQuery, setUsageQuery] = useState("");
  const [usageMetric, setUsageMetric] = useState<"points" | "calls">("points");
  const [usageData, setUsageData] = useState<AdminUsageResponse | null>(null);
  const [usageLoading, setUsageLoading] = useState(true);
  const [usageError, setUsageError] = useState("");
  const mounted = useRef(true);

  const loadUsage = useCallback(async (opts?: {
    nextRange?: ApiUsageRange;
    nextStartDate?: string;
    nextEndDate?: string;
    nextTool?: string;
    nextQ?: string;
  }) => {
    const activeRange = opts?.nextRange ?? usageRange;
    const startDate = opts?.nextStartDate ?? usageCustomDates.startDate;
    const endDate = opts?.nextEndDate ?? usageCustomDates.endDate;
    if (activeRange === "custom" && (!startDate || !endDate || startDate > endDate)) {
      setUsageError(text.text(locale, "usageCustomInvalid"));
      return;
    }
    setUsageLoading(true);
    setUsageError("");
    const query = new URLSearchParams({
      range: activeRange,
    });
    if (activeRange === "custom") {
      query.set("startDate", startDate);
      query.set("endDate", endDate);
    }
    const tool = opts?.nextTool ?? usageTool;
    const q = (opts?.nextQ ?? usageQuery).trim();
    if (tool) query.set("tool", tool);
    if (q) query.set("q", q);
    try {
      const next = await request<AdminUsageResponse>(`/api/admin/mcp/usage?${query.toString()}`);
      if (mounted.current) setUsageData(next);
    } catch (err) {
      if (mounted.current) setUsageError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setUsageLoading(false);
    }
  }, [locale, request, usageCustomDates.endDate, usageCustomDates.startDate, usageQuery, usageRange, usageTool]);

  const loadMetrics = useCallback(async (opts?: { nextRange?: McpMetricRange; nextApi?: "all" | McpMetricApiName }) => {
    setMetricsLoading(true);
    setMetricsError("");
    const query = new URLSearchParams({
      range: opts?.nextRange ?? metricsRange,
      api: opts?.nextApi ?? metricsApi,
    });
    try {
      const next = await request<MetricsResponse>(`/api/admin/mcp/metrics?${query.toString()}`);
      if (mounted.current) setMetricsData(next);
    } catch (err) {
      if (mounted.current) setMetricsError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setMetricsLoading(false);
    }
  }, [metricsApi, metricsRange, request]);

  const load = useCallback(async (opts?: { nextDays?: 1 | 7 | 30; nextSearch?: string; nextStatus?: "" | "active" | "revoked"; keepDraft?: boolean }) => {
    setLoading(true);
    setError("");
    const query = new URLSearchParams();
    query.set("days", String(opts?.nextDays ?? days));
    const q = (opts?.nextSearch ?? search).trim();
    const st = opts?.nextStatus ?? statusFilter;
    if (q) query.set("q", q);
    if (st) query.set("status", st);
    try {
      const next = await request<OverviewResponse>(`/api/admin/mcp?${query.toString()}`);
      if (!mounted.current) return;
      setData(next);
      if (!opts?.keepDraft) {
        setDraft(structuredClone(next.policy));
        setDirty(false);
      }
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [days, request, search, statusFilter]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);

  useEffect(() => {
    void loadMetrics();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadMetrics();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [loadMetrics]);

  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  const usageChartSeries = useMemo(() => {
    if (!usageData) return [];
    const otherLabel = text.text(locale, "usageSeriesOther");
    return usageData.dailyByTool.series.map((item) => ({
      id: item.id,
      label: item.id === "__other__"
        ? otherLabel
        : locale === "en"
          ? (item.subLabel ?? item.label)
          : item.label,
    }));
  }, [locale, usageData]);

  const statsByTool = useMemo(() => {
    return new Map((data?.stats.byTool ?? []).map((item) => [item.toolName, item]));
  }, [data]);

  const totalSelectedCount = selectedTools.size + selectedEndpoints.size;
  const allToolsSelected = selectedTools.size === MCP_TOOL_NAMES.length;
  const allEndpointsSelected = selectedEndpoints.size === MCP_ENDPOINT_NAMES.length;

  function updateDraft(updater: (current: McpApiPolicy) => McpApiPolicy) {
    setDraft((current) => (current ? updater(current) : current));
    setDirty(true);
    setNotice("");
  }

  function updateToolField(
    name: McpToolName,
    patch: Partial<McpConcurrencyLimitConfig & { enabled: boolean; points: number }>,
  ) {
    updateDraft((current) => ({
      ...current,
      tools: {
        ...current.tools,
        [name]: { ...current.tools[name], ...patch },
      },
    }));
  }

  function updateEndpointField(
    name: McpEndpointName,
    patch: Partial<McpConcurrencyLimitConfig & { enabled: boolean }>,
  ) {
    updateDraft((current) => ({
      ...current,
      endpoints: {
        ...current.endpoints,
        [name]: { ...current.endpoints[name], ...patch },
      },
    }));
  }

  function toggleToolSelection(name: McpToolName) {
    setSelectedTools((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  function toggleEndpointSelection(name: McpEndpointName) {
    setSelectedEndpoints((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  function applyBatch() {
    if (!draft) return;
    setError("");
    setNotice("");
    if (selectedTools.size === 0 && selectedEndpoints.size === 0) {
      setError(text.text(locale, "batchNoSelectionError"));
      return;
    }

    const points = parseOptionalNumber(batchForm.points);
    const maxConcurrentPerUser = parseOptionalInt(batchForm.maxConcurrentPerUser);
    const maxConcurrentGlobal = parseOptionalInt(batchForm.maxConcurrentGlobal);
    const rateLimitCount = parseOptionalInt(batchForm.rateLimitCount);
    const rateLimitWindowSeconds = parseOptionalInt(batchForm.rateLimitWindowSeconds);

    if (
      points === null
      || maxConcurrentPerUser === null
      || maxConcurrentGlobal === null
      || rateLimitCount === null
      || rateLimitWindowSeconds === null
    ) {
      setError(text.text(locale, "batchInvalidNumberError"));
      return;
    }

    const enabled = batchForm.status === "enable"
      ? true
      : batchForm.status === "disable"
        ? false
        : undefined;

    const hasEffectiveChange = enabled !== undefined
      || (points !== undefined && selectedTools.size > 0)
      || maxConcurrentPerUser !== undefined
      || maxConcurrentGlobal !== undefined
      || rateLimitCount !== undefined
      || rateLimitWindowSeconds !== undefined;

    if (!hasEffectiveChange) {
      setError(text.text(locale, "batchNoFieldsError"));
      return;
    }

    const patch: McpBatchPatchInput = {
      toolNames: Array.from(selectedTools),
      endpointNames: Array.from(selectedEndpoints),
      enabled,
      points: selectedTools.size > 0 ? points : undefined,
      maxConcurrentPerUser,
      maxConcurrentGlobal,
      rateLimitCount,
      rateLimitWindowSeconds,
    };

    try {
      const result = applyMcpPolicyBatchPatch(draft, patch);
      setDraft(result.policy);
      setDirty(true);
      const count = result.updatedTools.length + result.updatedEndpoints.length;
      if (result.clampedTargets.length > 0) {
        setNotice(text.text(locale, "batchAppliedClampedNotice", {
          count,
          clamped: result.clampedTargets.join(", "),
        }));
      } else {
        setNotice(text.text(locale, "batchAppliedNotice", { count }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function savePolicy() {
    if (!draft) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await request("/api/admin/mcp/policy", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          policy: draft,
          reason,
          expectedUpdatedAt: data?.updatedAt ?? null,
        }),
      });
      setReason("");
      await Promise.all([load(), loadMetrics()]);
      if (mounted.current) setNotice(text.text(locale, "savedNotice"));
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function revokeKey(keyId: string) {
    const revokeReason = (revokeReasons[keyId] ?? "").trim();
    setRevokingId(keyId);
    setError("");
    setNotice("");
    try {
      await request(`/api/admin/mcp/keys/${encodeURIComponent(keyId)}/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: revokeReason }),
      });
      setRevokeReasons((prev) => ({ ...prev, [keyId]: "" }));
      await load({ keepDraft: dirty });
      if (mounted.current) setNotice(text.text(locale, "revokedNotice"));
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setRevokingId(null);
    }
  }

  function restoreDefaults() {
    if (!data) return;
    updateDraft((current) => ({
      ...structuredClone(data.defaults),
      accessMode: current.accessMode,
    }));
  }

  function discardDraftChanges() {
    if (!data) return;
    setDraft(structuredClone(data.policy));
    setDirty(false);
    setReason("");
    setError("");
    setNotice("");
  }

  const explainUserConcurrent = text.text(locale, "explainUserConcurrent");
  const explainGlobalConcurrent = text.text(locale, "explainGlobalConcurrent");
  const explainRateCount = text.text(locale, "explainRateCount");
  const explainRateWindow = text.text(locale, "explainRateWindow");

  return (
    <div className="grid gap-6">
      {error && <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</p>}
      {notice && <p role="status" className="rounded-lg border border-primary/30 bg-primary/5 px-4 py-3 text-sm">{notice}</p>}

      <section className="space-y-4 rounded-xl border bg-card p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">{text.text(locale, "sectionOverview")}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{text.text(locale, "sectionOverviewHint")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label={text.text(locale, "windowDays")}
              className="h-9 rounded-md border bg-background px-2.5 text-sm"
              value={days}
              onChange={(event) => {
                const nextDays = Number(event.target.value) as 1 | 7 | 30;
                setDays(nextDays);
                void load({ nextDays, keepDraft: dirty });
              }}
            >
              <option value={1}>{text.text(locale, "days1")}</option>
              <option value={7}>{text.text(locale, "days7")}</option>
              <option value={30}>{text.text(locale, "days30")}</option>
            </select>
            <Button variant="outline" size="sm" disabled={loading || busy} onClick={() => void load({ keepDraft: dirty })}>
              {text.text(locale, "refresh")}
            </Button>
          </div>
        </div>

        {loading && !data ? (
          <p className="text-sm text-muted-foreground">{text.text(locale, "loading")}</p>
        ) : data && draft ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs text-muted-foreground">{text.text(locale, "statActiveKeys")}</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">{data.stats.activeKeys}</p>
              </div>
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs text-muted-foreground">{text.text(locale, "statCompletedCalls")}</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">{data.stats.completedCalls}</p>
              </div>
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs text-muted-foreground">{text.text(locale, "statChargedPoints")}</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">{data.stats.chargedPoints}</p>
              </div>
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs text-muted-foreground">{text.text(locale, "statFailedCalls")}</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">{data.stats.failedCalls}</p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 border-t pt-4">
              <Label className="flex items-center gap-2 text-sm">
                <span>{text.text(locale, "accessMode")}</span>
                <select
                  aria-label={text.text(locale, "accessMode")}
                  className="h-9 rounded-md border bg-background px-2.5 text-sm"
                  disabled={busy}
                  value={draft.accessMode}
                  onChange={(event) => updateDraft((current) => ({ ...current, accessMode: event.target.value as McpAccessMode }))}
                >
                  <option value="disabled">{text.text(locale, "modeDisabled")}</option>
                  <option value="admin">{text.text(locale, "modeAdmin")}</option>
                  <option value="public">{text.text(locale, "modePublic")}</option>
                </select>
              </Label>
              <span className="text-xs text-muted-foreground">
                {text.text(locale, data.source === "database" ? "sourceDatabase" : "sourceDefault")}
                {" · "}
                {text.text(locale, "lastUpdated")}: {formatDateTime(data.updatedAt, locale, text.text(locale, "neverUpdated"))}
              </span>
              {dirty && <span className="text-xs font-medium text-amber-600 dark:text-amber-300">{text.text(locale, "unsavedHint")}</span>}
            </div>
          </>
        ) : null}
      </section>

      <section className="space-y-4 rounded-xl border bg-card p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">{text.text(locale, "sectionMetrics")}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{text.text(locale, "sectionMetricsHint")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label={text.text(locale, "metricsApiFilter")}
              className="h-9 rounded-md border bg-background px-2.5 text-sm"
              value={metricsApi}
              onChange={(event) => {
                const nextApi = event.target.value as "all" | McpMetricApiName;
                setMetricsApi(nextApi);
                void loadMetrics({ nextApi });
              }}
            >
              <option value="all">{text.text(locale, "metricsAllApis")}</option>
              {MCP_TOOL_CATALOG.map((meta) => (
                <option key={meta.name} value={meta.name}>
                  {locale === "en" ? meta.titleEn : meta.titleZh} ({meta.name})
                </option>
              ))}
              {MCP_ENDPOINT_CATALOG.map((meta) => {
                const metricKey = mcpEndpointMetricName(meta.name);
                return (
                  <option key={metricKey} value={metricKey}>
                    {locale === "en" ? meta.titleEn : meta.titleZh} ({meta.path})
                  </option>
                );
              })}
            </select>
            <div className="inline-flex rounded-md border bg-background p-0.5">
              {(["1h", "24h", "7d", "30d"] as const).map((rangeOption) => {
                const labelKey = rangeOption === "1h"
                  ? "metricsRange1h"
                  : rangeOption === "24h"
                    ? "metricsRange24h"
                    : rangeOption === "7d"
                      ? "metricsRange7d"
                      : "metricsRange30d";
                return (
                  <Button
                    key={rangeOption}
                    type="button"
                    size="sm"
                    variant={metricsRange === rangeOption ? "default" : "ghost"}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => {
                      setMetricsRange(rangeOption);
                      void loadMetrics({ nextRange: rangeOption });
                    }}
                  >
                    {text.text(locale, labelKey)}
                  </Button>
                );
              })}
            </div>
            <Button type="button" variant="outline" size="sm" disabled={metricsLoading} onClick={() => void loadMetrics()}>
              {text.text(locale, "metricsRefresh")}
            </Button>
          </div>
        </div>

        {metricsError && (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {metricsError}
          </p>
        )}

        {metricsData && (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs text-muted-foreground">{text.text(locale, "metricsLiveActive")}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">{metricsData.summary.currentActiveGlobal}</p>
              </div>
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs text-muted-foreground">{text.text(locale, "metricsPeakConcurrent")}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">{metricsData.summary.maxPeakConcurrent}</p>
              </div>
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs text-muted-foreground">{text.text(locale, "metricsTotalRequests")}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">{metricsData.summary.totalRequests}</p>
              </div>
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs text-muted-foreground">{text.text(locale, "metricsTotalRejected")}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">{metricsData.summary.totalRejected}</p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                {metricsData.live.length > 0 ? (
                  <>
                    <span className="font-medium text-foreground">{text.text(locale, "metricsLiveSlots")}</span>
                    {metricsData.live.map((item) => (
                      <span key={item.apiName} className="rounded bg-background px-2 py-0.5 font-mono text-foreground border">
                        {item.apiName}: {item.activeGlobal}/{item.maxConcurrentGlobal}
                      </span>
                    ))}
                  </>
                ) : (
                  <span>{text.text(locale, "metricsLiveIdle")}</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input type="checkbox" checked={showPeak} onChange={(event) => setShowPeak(event.target.checked)} />
                  <span>{text.text(locale, "chartSeriesPeak")}</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input type="checkbox" checked={showRequests} onChange={(event) => setShowRequests(event.target.checked)} />
                  <span>{text.text(locale, "chartSeriesRequests")}</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input type="checkbox" checked={showRejected} onChange={(event) => setShowRejected(event.target.checked)} />
                  <span>{text.text(locale, "chartSeriesRejected")}</span>
                </label>
              </div>
            </div>

            <ClientOnly fallback={<Skeleton className="h-[280px] rounded-xl sm:h-[320px]" aria-label={text.text(locale, "chartLoading")} />}>
              <Suspense fallback={<Skeleton className="h-[280px] rounded-xl sm:h-[320px]" aria-label={text.text(locale, "chartLoading")} />}>
                <LazyMetricsChart
                  series={metricsData.series}
                  range={metricsData.range}
                  limitReference={metricsData.limitReference}
                  showPeak={showPeak}
                  showRequests={showRequests}
                  showRejected={showRejected}
                />
              </Suspense>
            </ClientOnly>
          </>
        )}
      </section>

      <section className="space-y-4 rounded-xl border bg-card p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">{text.text(locale, "sectionPointsUsage")}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{text.text(locale, "sectionPointsUsageHint")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label={text.text(locale, "usageRangeLabel")}
              className="h-8 rounded-md border bg-background px-2.5 text-xs font-medium"
              value={usageRange}
              onChange={(event) => {
                const nextRange = event.target.value as ApiUsageRange;
                setUsageRange(nextRange);
                void loadUsage({ nextRange });
              }}
            >
              <option value="today">{text.text(locale, "usageRangeToday")}</option>
              <option value="yesterday">{text.text(locale, "usageRangeYesterday")}</option>
              <option value="7d">{text.text(locale, "usageRange7d")}</option>
              <option value="30d">{text.text(locale, "usageRange30d")}</option>
              <option value="this_month">{text.text(locale, "usageRangeThisMonth")}</option>
              <option value="last_month">{text.text(locale, "usageRangeLastMonth")}</option>
              <option value="custom">{text.text(locale, "usageRangeCustom")}</option>
            </select>
            {usageRange === "custom" && (
              <div className="inline-flex flex-wrap items-center gap-1.5">
                <div className="relative inline-flex items-center">
                  <input
                    type="date"
                    aria-label={text.text(locale, "usageCustomStart")}
                    className="relative h-8 cursor-pointer rounded-md border bg-background pl-2.5 pr-8 text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:inset-0 [&::-webkit-calendar-picker-indicator]:h-full [&::-webkit-calendar-picker-indicator]:w-full [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-0"
                    value={usageCustomDates.startDate}
                    max={usageCustomDates.endDate || undefined}
                    onChange={(event) => {
                      const nextStart = event.target.value;
                      setUsageCustomDates((prev) => ({ ...prev, startDate: nextStart }));
                      void loadUsage({ nextRange: "custom", nextStartDate: nextStart });
                    }}
                  />
                  <Calendar className="pointer-events-none absolute right-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
                </div>
                <span className="text-xs text-muted-foreground">–</span>
                <div className="relative inline-flex items-center">
                  <input
                    type="date"
                    aria-label={text.text(locale, "usageCustomEnd")}
                    className="relative h-8 cursor-pointer rounded-md border bg-background pl-2.5 pr-8 text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:inset-0 [&::-webkit-calendar-picker-indicator]:h-full [&::-webkit-calendar-picker-indicator]:w-full [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-0"
                    value={usageCustomDates.endDate}
                    min={usageCustomDates.startDate || undefined}
                    onChange={(event) => {
                      const nextEnd = event.target.value;
                      setUsageCustomDates((prev) => ({ ...prev, endDate: nextEnd }));
                      void loadUsage({ nextRange: "custom", nextEndDate: nextEnd });
                    }}
                  />
                  <Calendar className="pointer-events-none absolute right-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
                </div>
              </div>
            )}
            <div className="inline-flex rounded-md border bg-background p-0.5">
              <Button
                type="button"
                size="sm"
                variant={usageMetric === "points" ? "default" : "ghost"}
                className="h-7 px-2.5 text-xs"
                onClick={() => setUsageMetric("points")}
              >
                {text.text(locale, "usageMetricPoints")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={usageMetric === "calls" ? "default" : "ghost"}
                className="h-7 px-2.5 text-xs"
                onClick={() => setUsageMetric("calls")}
              >
                {text.text(locale, "usageMetricCalls")}
              </Button>
            </div>
          </div>
        </div>

        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void loadUsage({ nextQ: usageQuery });
          }}
        >
          <select
            aria-label={text.text(locale, "usageToolFilter")}
            className="h-9 rounded-md border bg-background px-2.5 text-sm"
            value={usageTool}
            onChange={(event) => {
              const nextTool = event.target.value;
              setUsageTool(nextTool);
              void loadUsage({ nextTool });
            }}
          >
            <option value="">{text.text(locale, "usageAllTools")}</option>
            {MCP_TOOL_CATALOG.map((meta) => (
              <option key={meta.name} value={meta.name}>
                {locale === "en" ? meta.titleEn : meta.titleZh} ({meta.name})
              </option>
            ))}
          </select>
          <Input
            className="min-w-[220px] flex-1"
            placeholder={text.text(locale, "usageSearchPlaceholder")}
            value={usageQuery}
            onChange={(event) => setUsageQuery(event.target.value)}
          />
          <Button type="submit" variant="outline" size="sm" disabled={usageLoading}>
            {text.text(locale, "searchButton")}
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={usageLoading} onClick={() => void loadUsage()}>
            {text.text(locale, "metricsRefresh")}
          </Button>
        </form>

        {usageError && (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {usageError}
          </p>
        )}

        {usageData && (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs text-muted-foreground">{text.text(locale, "usagePeriodPoints")}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">
                  {formatPoints(usageData.summary.totalPoints)} {text.text(locale, "usagePointsUnit")}
                </p>
              </div>
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs text-muted-foreground">{text.text(locale, "usageLifetimePoints")}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">
                  {formatPoints(usageData.lifetime.totalPoints)} {text.text(locale, "usagePointsUnit")}
                </p>
              </div>
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs text-muted-foreground">{text.text(locale, "usagePaidTotalCalls")}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">
                  {usageData.summary.paidCalls} / {usageData.summary.totalCalls}
                </p>
              </div>
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs text-muted-foreground">{text.text(locale, "usageActiveUsers")}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">{usageData.summary.activeUsers}</p>
              </div>
            </div>

            <ClientOnly fallback={<Skeleton className="h-[260px] rounded-xl sm:h-[300px]" aria-label={text.text(locale, "chartLoading")} />}>
              <Suspense fallback={<Skeleton className="h-[260px] rounded-xl sm:h-[300px]" aria-label={text.text(locale, "chartLoading")} />}>
                <LazyPointsUsageChart
                  data={usageMetric === "points" ? usageData.dailyByTool.points : usageData.dailyByTool.calls}
                  series={usageChartSeries}
                  unitSuffix={text.text(locale, usageMetric === "points" ? "usagePointsUnit" : "usageCallsUnit")}
                  allowDecimals={usageMetric === "points"}
                  emptyLabel={text.text(locale, "usageChartEmpty")}
                  dataAttr="data-admin-api-points-chart"
                />
              </Suspense>
            </ClientOnly>

            <div className="grid gap-4 lg:grid-cols-2">
              <div className="rounded-lg border bg-background p-3.5">
                <h3 className="text-xs font-semibold text-muted-foreground">{text.text(locale, "usageTopToolsTitle")}</h3>
                {usageData.byTool.length > 0 ? (
                  <ul className="mt-2 divide-y text-xs">
                    {usageData.byTool.slice(0, 6).map((item) => (
                      <li key={item.toolName} className="flex items-center justify-between gap-2 py-2">
                        <div className="min-w-0">
                          <div className="truncate font-medium">{locale === "en" ? item.titleEn : item.titleZh}</div>
                          <div className="font-mono text-[11px] text-muted-foreground">{item.toolName}</div>
                        </div>
                        <div className="shrink-0 text-right tabular-nums">
                          <div className="font-semibold">
                            {formatPoints(item.points)} {text.text(locale, "usagePointsUnit")}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {item.calls} {text.text(locale, "usageCallsUnit")}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-3 text-xs text-muted-foreground">{text.text(locale, "usageEmptyList")}</p>
                )}
              </div>

              <div className="rounded-lg border bg-background p-3.5">
                <h3 className="text-xs font-semibold text-muted-foreground">{text.text(locale, "usageTopUsersTitle")}</h3>
                {usageData.topUsers.length > 0 ? (
                  <ul className="mt-2 divide-y text-xs">
                    {usageData.topUsers.slice(0, 6).map((consumer) => (
                      <li key={consumer.userId} className="flex items-center justify-between gap-2 py-2">
                        <div className="min-w-0">
                          <div className="truncate font-medium">{consumer.userEmail ?? consumer.userId}</div>
                          {consumer.userName && (
                            <div className="truncate text-[11px] text-muted-foreground">{consumer.userName}</div>
                          )}
                        </div>
                        <div className="shrink-0 text-right tabular-nums">
                          <div className="font-semibold">
                            {formatPoints(consumer.points)} {text.text(locale, "usagePointsUnit")}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {consumer.calls} {text.text(locale, "usageCallsUnit")}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-3 text-xs text-muted-foreground">{text.text(locale, "usageEmptyList")}</p>
                )}
              </div>
            </div>
          </>
        )}
      </section>

      {draft && (
        <>
          <section className="space-y-4 rounded-xl border bg-card p-4 sm:p-6">
            <div className="rounded-lg border bg-muted/40 p-3.5">
              <h3 className="text-xs font-semibold tracking-wide text-foreground">{text.text(locale, "explainTitle")}</h3>
              <dl className="mt-2.5 grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
                <div className="space-y-1">
                  <dt className="font-medium text-foreground">{text.text(locale, "colUserConcurrent")}</dt>
                  <dd className="leading-relaxed text-muted-foreground">{explainUserConcurrent}</dd>
                </div>
                <div className="space-y-1">
                  <dt className="font-medium text-foreground">{text.text(locale, "colGlobalConcurrent")}</dt>
                  <dd className="leading-relaxed text-muted-foreground">{explainGlobalConcurrent}</dd>
                </div>
                <div className="space-y-1">
                  <dt className="font-medium text-foreground">{text.text(locale, "colRateCount")}</dt>
                  <dd className="leading-relaxed text-muted-foreground">{explainRateCount}</dd>
                </div>
                <div className="space-y-1">
                  <dt className="font-medium text-foreground">{text.text(locale, "colRateWindow")}</dt>
                  <dd className="leading-relaxed text-muted-foreground">{explainRateWindow}</dd>
                </div>
              </dl>
            </div>

            <div className="space-y-3 rounded-lg border bg-background p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold">{text.text(locale, "batchTitle")}</h3>
                  <p className="mt-0.5 text-xs text-muted-foreground">{text.text(locale, "batchHint")}</p>
                </div>
                <span className="rounded-md bg-muted px-2.5 py-1 text-xs font-medium tabular-nums">
                  {text.text(locale, "batchSelectedCount", {
                    total: totalSelectedCount,
                    tools: selectedTools.size,
                    endpoints: selectedEndpoints.size,
                  })}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setSelectedTools(new Set(MCP_TOOL_NAMES));
                    setSelectedEndpoints(new Set(MCP_ENDPOINT_NAMES));
                  }}
                >
                  {text.text(locale, "batchSelectAll")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => setSelectedTools(new Set(MCP_TOOL_NAMES))}
                >
                  {text.text(locale, "batchSelectTools")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => setSelectedTools(new Set(MCP_TOOL_CATALOG.filter((m) => m.category === "readonly").map((m) => m.name)))}
                >
                  {text.text(locale, "batchSelectReadonly")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => setSelectedTools(new Set(MCP_TOOL_CATALOG.filter((m) => m.category === "analysis").map((m) => m.name)))}
                >
                  {text.text(locale, "batchSelectAnalysis")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => setSelectedEndpoints(new Set(MCP_ENDPOINT_NAMES))}
                >
                  {text.text(locale, "batchSelectEndpoints")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy || totalSelectedCount === 0}
                  onClick={() => {
                    setSelectedTools(new Set());
                    setSelectedEndpoints(new Set());
                  }}
                >
                  {text.text(locale, "batchClearSelection")}
                </Button>
              </div>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
                <Label className="grid gap-1 text-xs">
                  <span className="text-muted-foreground">{text.text(locale, "colStatus")}</span>
                  <select
                    aria-label={text.text(locale, "colStatus")}
                    className="h-8 rounded-md border bg-background px-2 text-xs"
                    disabled={busy}
                    value={batchForm.status}
                    onChange={(event) => setBatchForm((prev) => ({ ...prev, status: event.target.value as BatchFormState["status"] }))}
                  >
                    <option value="">{text.text(locale, "batchStatusKeep")}</option>
                    <option value="enable">{text.text(locale, "batchStatusEnable")}</option>
                    <option value="disable">{text.text(locale, "batchStatusDisable")}</option>
                  </select>
                </Label>
                <Label className="grid gap-1 text-xs">
                  <span className="text-muted-foreground">{text.text(locale, "colPoints")}</span>
                  <Input
                    type="number"
                    step="0.01"
                    min={0}
                    max={1000}
                    disabled={busy || (totalSelectedCount > 0 && selectedTools.size === 0)}
                    placeholder={selectedTools.size === 0 && selectedEndpoints.size > 0
                      ? text.text(locale, "batchPointsToolsOnly")
                      : text.text(locale, "batchKeepPlaceholder")}
                    className="h-8 text-xs tabular-nums"
                    value={batchForm.points}
                    onChange={(event) => setBatchForm((prev) => ({ ...prev, points: event.target.value }))}
                  />
                </Label>
                <Label className="grid gap-1 text-xs" title={explainUserConcurrent}>
                  <span className="text-muted-foreground">{text.text(locale, "colUserConcurrent")}</span>
                  <Input
                    type="number"
                    step={1}
                    min={1}
                    max={500}
                    disabled={busy}
                    placeholder={text.text(locale, "batchKeepPlaceholder")}
                    className="h-8 text-xs tabular-nums"
                    value={batchForm.maxConcurrentPerUser}
                    onChange={(event) => setBatchForm((prev) => ({ ...prev, maxConcurrentPerUser: event.target.value }))}
                  />
                </Label>
                <Label className="grid gap-1 text-xs" title={explainGlobalConcurrent}>
                  <span className="text-muted-foreground">{text.text(locale, "colGlobalConcurrent")}</span>
                  <Input
                    type="number"
                    step={1}
                    min={1}
                    max={500}
                    disabled={busy}
                    placeholder={text.text(locale, "batchKeepPlaceholder")}
                    className="h-8 text-xs tabular-nums"
                    value={batchForm.maxConcurrentGlobal}
                    onChange={(event) => setBatchForm((prev) => ({ ...prev, maxConcurrentGlobal: event.target.value }))}
                  />
                </Label>
                <Label className="grid gap-1 text-xs" title={explainRateCount}>
                  <span className="text-muted-foreground">{text.text(locale, "colRateCount")}</span>
                  <Input
                    type="number"
                    step={1}
                    min={1}
                    max={100_000}
                    disabled={busy}
                    placeholder={text.text(locale, "batchKeepPlaceholder")}
                    className="h-8 text-xs tabular-nums"
                    value={batchForm.rateLimitCount}
                    onChange={(event) => setBatchForm((prev) => ({ ...prev, rateLimitCount: event.target.value }))}
                  />
                </Label>
                <Label className="grid gap-1 text-xs" title={explainRateWindow}>
                  <span className="text-muted-foreground">{text.text(locale, "colRateWindow")}</span>
                  <Input
                    type="number"
                    step={1}
                    min={1}
                    max={86_400}
                    disabled={busy}
                    placeholder={text.text(locale, "batchKeepPlaceholder")}
                    className="h-8 text-xs tabular-nums"
                    value={batchForm.rateLimitWindowSeconds}
                    onChange={(event) => setBatchForm((prev) => ({ ...prev, rateLimitWindowSeconds: event.target.value }))}
                  />
                </Label>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" disabled={busy || totalSelectedCount === 0} onClick={applyBatch}>
                  {text.text(locale, "batchApply")}
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setBatchForm(EMPTY_BATCH_FORM)}>
                  {text.text(locale, "batchClearInputs")}
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-start justify-between gap-3 pt-2">
              <div>
                <h2 className="text-base font-semibold">{text.text(locale, "sectionTools")}</h2>
                <p className="mt-1 text-sm text-muted-foreground">{text.text(locale, "sectionToolsHint")}</p>
              </div>
              <Button variant="outline" size="sm" disabled={busy} onClick={restoreDefaults}>
                {text.text(locale, "resetDefaults")}
              </Button>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[1040px] border-collapse text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="w-9 py-2 pr-2 font-medium">
                      <input
                        type="checkbox"
                        aria-label={text.text(locale, "colSelectAllTools")}
                        disabled={busy}
                        checked={allToolsSelected}
                        onChange={(event) => setSelectedTools(event.target.checked ? new Set(MCP_TOOL_NAMES) : new Set())}
                      />
                    </th>
                    <th className="py-2 pr-3 font-medium">{text.text(locale, "colTool")}</th>
                    <th className="py-2 pr-3 font-medium">{text.text(locale, "colStatus")}</th>
                    <th className="py-2 pr-3 font-medium">{text.text(locale, "colPoints")}</th>
                    <th className="py-2 pr-3 font-medium" title={explainUserConcurrent}>
                      <div>{text.text(locale, "colUserConcurrent")}</div>
                      <div className="text-[11px] font-normal text-muted-foreground/80">{text.text(locale, "colUserConcurrentSub")}</div>
                    </th>
                    <th className="py-2 pr-3 font-medium" title={explainGlobalConcurrent}>
                      <div>{text.text(locale, "colGlobalConcurrent")}</div>
                      <div className="text-[11px] font-normal text-muted-foreground/80">{text.text(locale, "colGlobalConcurrentSub")}</div>
                    </th>
                    <th className="py-2 pr-3 font-medium" title={explainRateCount}>
                      <div>{text.text(locale, "colRateCount")}</div>
                      <div className="text-[11px] font-normal text-muted-foreground/80">{text.text(locale, "colRateCountSub")}</div>
                    </th>
                    <th className="py-2 pr-3 font-medium" title={explainRateWindow}>
                      <div>{text.text(locale, "colRateWindow")}</div>
                      <div className="text-[11px] font-normal text-muted-foreground/80">{text.text(locale, "colRateWindowSub")}</div>
                    </th>
                    <th className="py-2 font-medium">{text.text(locale, "colCalls")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {MCP_TOOL_CATALOG.map((meta) => {
                    const entry = draft.tools[meta.name];
                    const stat = statsByTool.get(meta.name);
                    const checked = selectedTools.has(meta.name);
                    const windowHint = formatWindowReadable(entry.rateLimitWindowSeconds, locale);
                    return (
                      <tr key={meta.name} className={checked ? "bg-primary/5" : undefined}>
                        <td className="py-2.5 pr-2">
                          <input
                            type="checkbox"
                            aria-label={meta.name}
                            disabled={busy}
                            checked={checked}
                            onChange={() => toggleToolSelection(meta.name)}
                          />
                        </td>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium">{locale === "en" ? meta.titleEn : meta.titleZh}</div>
                          <div className="font-mono text-xs text-muted-foreground">POST {meta.path}</div>
                          {meta.maxConcurrentLimit <= 10 && (
                            <div className="text-[11px] text-amber-600 dark:text-amber-300">
                              {text.text(locale, "maxConcurrentCapHint", { max: meta.maxConcurrentLimit })}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 pr-3">
                          <label className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap">
                            <input
                              type="checkbox"
                              disabled={busy}
                              checked={entry.enabled}
                              onChange={(event) => updateToolField(meta.name, { enabled: event.target.checked })}
                            />
                            <span className={entry.enabled ? "" : "text-muted-foreground"}>
                              {text.text(locale, entry.enabled ? "enabledLabel" : "disabledLabel")}
                            </span>
                          </label>
                        </td>
                        <td className="py-2.5 pr-3">
                          <Input
                            type="number"
                            step="0.01"
                            min={0}
                            max={1000}
                            disabled={busy}
                            aria-label={`${meta.name} points`}
                            className="h-8 w-24 tabular-nums"
                            value={entry.points}
                            onChange={(event) => {
                              const parsed = Number(event.target.value);
                              if (!Number.isFinite(parsed) || parsed < 0) return;
                              updateToolField(meta.name, { points: parsed });
                            }}
                          />
                        </td>
                        <td className="py-2.5 pr-3">
                          <Input
                            type="number"
                            step={1}
                            min={1}
                            max={meta.maxConcurrentLimit}
                            disabled={busy}
                            aria-label={`${meta.name} maxConcurrentPerUser`}
                            className="h-8 w-20 tabular-nums"
                            value={entry.maxConcurrentPerUser}
                            onChange={(event) => {
                              const parsed = Number.parseInt(event.target.value, 10);
                              if (!Number.isFinite(parsed)) return;
                              updateToolField(meta.name, { maxConcurrentPerUser: parsed });
                            }}
                          />
                        </td>
                        <td className="py-2.5 pr-3">
                          <Input
                            type="number"
                            step={1}
                            min={1}
                            max={meta.maxConcurrentLimit}
                            disabled={busy}
                            aria-label={`${meta.name} maxConcurrentGlobal`}
                            className="h-8 w-20 tabular-nums"
                            value={entry.maxConcurrentGlobal}
                            onChange={(event) => {
                              const parsed = Number.parseInt(event.target.value, 10);
                              if (!Number.isFinite(parsed)) return;
                              updateToolField(meta.name, { maxConcurrentGlobal: parsed });
                            }}
                          />
                        </td>
                        <td className="py-2.5 pr-3">
                          <Input
                            type="number"
                            step={1}
                            min={1}
                            max={100_000}
                            disabled={busy}
                            aria-label={`${meta.name} rateLimitCount`}
                            className="h-8 w-24 tabular-nums"
                            value={entry.rateLimitCount}
                            onChange={(event) => {
                              const parsed = Number.parseInt(event.target.value, 10);
                              if (!Number.isFinite(parsed)) return;
                              updateToolField(meta.name, { rateLimitCount: parsed });
                            }}
                          />
                        </td>
                        <td className="py-2.5 pr-3">
                          <Input
                            type="number"
                            step={1}
                            min={1}
                            max={86_400}
                            disabled={busy}
                            aria-label={`${meta.name} rateLimitWindowSeconds`}
                            className="h-8 w-24 tabular-nums"
                            value={entry.rateLimitWindowSeconds}
                            onChange={(event) => {
                              const parsed = Number.parseInt(event.target.value, 10);
                              if (!Number.isFinite(parsed)) return;
                              updateToolField(meta.name, { rateLimitWindowSeconds: parsed });
                            }}
                          />
                          {windowHint && (
                            <div className="mt-0.5 text-[11px] text-muted-foreground">{windowHint}</div>
                          )}
                        </td>
                        <td className="py-2.5 font-mono text-xs text-muted-foreground whitespace-nowrap">
                          {stat ? `${stat.totalCalls} / ${stat.chargedPoints}` : "0 / 0"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section className="space-y-4 rounded-xl border bg-card p-4 sm:p-6">
            <div>
              <h2 className="text-base font-semibold">{text.text(locale, "sectionEndpoints")}</h2>
              <p className="mt-1 text-sm text-muted-foreground">{text.text(locale, "sectionEndpointsHint")}</p>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px] border-collapse text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="w-9 py-2 pr-2 font-medium">
                      <input
                        type="checkbox"
                        aria-label={text.text(locale, "colSelectAllEndpoints")}
                        disabled={busy}
                        checked={allEndpointsSelected}
                        onChange={(event) => setSelectedEndpoints(event.target.checked ? new Set(MCP_ENDPOINT_NAMES) : new Set())}
                      />
                    </th>
                    <th className="py-2 pr-3 font-medium">{text.text(locale, "colEndpoint")}</th>
                    <th className="py-2 pr-3 font-medium">{text.text(locale, "colStatus")}</th>
                    <th className="py-2 pr-3 font-medium" title={explainUserConcurrent}>
                      <div>{text.text(locale, "colUserConcurrent")}</div>
                      <div className="text-[11px] font-normal text-muted-foreground/80">{text.text(locale, "colUserConcurrentSub")}</div>
                    </th>
                    <th className="py-2 pr-3 font-medium" title={explainGlobalConcurrent}>
                      <div>{text.text(locale, "colGlobalConcurrent")}</div>
                      <div className="text-[11px] font-normal text-muted-foreground/80">{text.text(locale, "colGlobalConcurrentSub")}</div>
                    </th>
                    <th className="py-2 pr-3 font-medium" title={explainRateCount}>
                      <div>{text.text(locale, "colRateCount")}</div>
                      <div className="text-[11px] font-normal text-muted-foreground/80">{text.text(locale, "colRateCountSub")}</div>
                    </th>
                    <th className="py-2 font-medium" title={explainRateWindow}>
                      <div>{text.text(locale, "colRateWindow")}</div>
                      <div className="text-[11px] font-normal text-muted-foreground/80">{text.text(locale, "colRateWindowSub")}</div>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {MCP_ENDPOINT_CATALOG.map((meta) => {
                    const entry = draft.endpoints[meta.name];
                    const checked = selectedEndpoints.has(meta.name);
                    const windowHint = formatWindowReadable(entry.rateLimitWindowSeconds, locale);
                    return (
                      <tr key={meta.name} className={checked ? "bg-primary/5" : undefined}>
                        <td className="py-2.5 pr-2">
                          <input
                            type="checkbox"
                            aria-label={meta.path}
                            disabled={busy}
                            checked={checked}
                            onChange={() => toggleEndpointSelection(meta.name)}
                          />
                        </td>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium">{locale === "en" ? meta.titleEn : meta.titleZh}</div>
                          <div className="font-mono text-xs text-muted-foreground">{meta.method} {meta.path}</div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <label className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap">
                            <input
                              type="checkbox"
                              disabled={busy}
                              checked={entry.enabled}
                              onChange={(event) => updateEndpointField(meta.name, { enabled: event.target.checked })}
                            />
                            <span className={entry.enabled ? "" : "text-muted-foreground"}>
                              {text.text(locale, entry.enabled ? "enabledLabel" : "disabledLabel")}
                            </span>
                          </label>
                        </td>
                        <td className="py-2.5 pr-3">
                          <Input
                            type="number"
                            step={1}
                            min={1}
                            max={500}
                            disabled={busy}
                            aria-label={`${meta.name} maxConcurrentPerUser`}
                            className="h-8 w-20 tabular-nums"
                            value={entry.maxConcurrentPerUser}
                            onChange={(event) => {
                              const parsed = Number.parseInt(event.target.value, 10);
                              if (!Number.isFinite(parsed)) return;
                              updateEndpointField(meta.name, { maxConcurrentPerUser: parsed });
                            }}
                          />
                        </td>
                        <td className="py-2.5 pr-3">
                          <Input
                            type="number"
                            step={1}
                            min={1}
                            max={500}
                            disabled={busy}
                            aria-label={`${meta.name} maxConcurrentGlobal`}
                            className="h-8 w-20 tabular-nums"
                            value={entry.maxConcurrentGlobal}
                            onChange={(event) => {
                              const parsed = Number.parseInt(event.target.value, 10);
                              if (!Number.isFinite(parsed)) return;
                              updateEndpointField(meta.name, { maxConcurrentGlobal: parsed });
                            }}
                          />
                        </td>
                        <td className="py-2.5 pr-3">
                          <Input
                            type="number"
                            step={1}
                            min={1}
                            max={100_000}
                            disabled={busy}
                            aria-label={`${meta.name} rateLimitCount`}
                            className="h-8 w-24 tabular-nums"
                            value={entry.rateLimitCount}
                            onChange={(event) => {
                              const parsed = Number.parseInt(event.target.value, 10);
                              if (!Number.isFinite(parsed)) return;
                              updateEndpointField(meta.name, { rateLimitCount: parsed });
                            }}
                          />
                        </td>
                        <td className="py-2.5">
                          <Input
                            type="number"
                            step={1}
                            min={1}
                            max={86_400}
                            disabled={busy}
                            aria-label={`${meta.name} rateLimitWindowSeconds`}
                            className="h-8 w-24 tabular-nums"
                            value={entry.rateLimitWindowSeconds}
                            onChange={(event) => {
                              const parsed = Number.parseInt(event.target.value, 10);
                              if (!Number.isFinite(parsed)) return;
                              updateEndpointField(meta.name, { rateLimitWindowSeconds: parsed });
                            }}
                          />
                          {windowHint && (
                            <div className="mt-0.5 text-[11px] text-muted-foreground">{windowHint}</div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section className="space-y-4 rounded-xl border bg-card p-4 sm:p-6">
            <div>
              <h2 className="text-base font-semibold">{text.text(locale, "sectionGuards")}</h2>
              <p className="mt-1 text-sm text-muted-foreground">{text.text(locale, "sectionGuardsHint")}</p>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <Label className="grid gap-1.5 text-sm">
                <span className="text-xs text-muted-foreground">{text.text(locale, "guardZeroFreePerMin")}</span>
                <Input
                  type="number"
                  min={1}
                  max={1_000}
                  step={1}
                  disabled={busy}
                  className="h-9 tabular-nums"
                  value={draft.globalGuards.zeroBalanceFreePerMin}
                  onChange={(event) => {
                    const parsed = Number.parseInt(event.target.value, 10);
                    if (!Number.isFinite(parsed)) return;
                    updateDraft((current) => ({
                      ...current,
                      globalGuards: { ...current.globalGuards, zeroBalanceFreePerMin: parsed },
                    }));
                  }}
                />
              </Label>
              <Label className="grid gap-1.5 text-sm">
                <span className="text-xs text-muted-foreground">{text.text(locale, "guardZeroFreePerHour")}</span>
                <Input
                  type="number"
                  min={1}
                  max={10_000}
                  step={1}
                  disabled={busy}
                  className="h-9 tabular-nums"
                  value={draft.globalGuards.zeroBalanceFreePerHour}
                  onChange={(event) => {
                    const parsed = Number.parseInt(event.target.value, 10);
                    if (!Number.isFinite(parsed)) return;
                    updateDraft((current) => ({
                      ...current,
                      globalGuards: { ...current.globalGuards, zeroBalanceFreePerHour: parsed },
                    }));
                  }}
                />
              </Label>
              <Label className="grid gap-1.5 text-sm">
                <span className="text-xs text-muted-foreground">{text.text(locale, "guardIpFallbackPerMin")}</span>
                <Input
                  type="number"
                  min={10}
                  max={100_000}
                  step={1}
                  disabled={busy || !draft.globalGuards.ipFallbackEnabled}
                  className="h-9 tabular-nums"
                  value={draft.globalGuards.ipFallbackPerMin}
                  onChange={(event) => {
                    const parsed = Number.parseInt(event.target.value, 10);
                    if (!Number.isFinite(parsed)) return;
                    updateDraft((current) => ({
                      ...current,
                      globalGuards: { ...current.globalGuards, ipFallbackPerMin: parsed },
                    }));
                  }}
                />
              </Label>
            </div>

            <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                disabled={busy}
                checked={draft.globalGuards.ipFallbackEnabled}
                onChange={(event) => {
                  const enabled = event.target.checked;
                  updateDraft((current) => ({
                    ...current,
                    globalGuards: { ...current.globalGuards, ipFallbackEnabled: enabled },
                  }));
                }}
              />
              <span>{text.text(locale, "guardIpFallbackEnabled")}</span>
            </label>

            <form
              className="flex flex-wrap items-end gap-3 border-t pt-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (!busy && reason.trim()) void savePolicy();
              }}
            >
              <Label className="grid min-w-[260px] flex-1 gap-1.5 text-sm">
                <span className="text-xs text-muted-foreground">{text.text(locale, "changeReason")}</span>
                <Input
                  disabled={busy}
                  placeholder={text.text(locale, "changeReasonPlaceholder")}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                />
              </Label>
              {dirty && (
                <Button type="button" variant="outline" disabled={busy} onClick={discardDraftChanges}>
                  {text.text(locale, "discardChanges")}
                </Button>
              )}
              <Button type="submit" disabled={busy || !reason.trim()}>
                {text.text(locale, busy ? "saving" : "savePolicy")}
              </Button>
            </form>
          </section>
        </>
      )}

      <section className="space-y-4 rounded-xl border bg-card p-4 sm:p-6">
        <div>
          <h2 className="text-base font-semibold">{text.text(locale, "sectionKeys")}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{text.text(locale, "sectionKeysHint")}</p>
        </div>

        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void load({ nextSearch: search, nextStatus: statusFilter, keepDraft: dirty });
          }}
        >
          <Input
            className="min-w-[220px] flex-1"
            placeholder={text.text(locale, "searchPlaceholder")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <select
            aria-label={text.text(locale, "colKeyStatus")}
            className="h-9 rounded-md border bg-background px-2.5 text-sm"
            value={statusFilter}
            onChange={(event) => {
              const nextStatus = event.target.value as "" | "active" | "revoked";
              setStatusFilter(nextStatus);
              void load({ nextStatus, keepDraft: dirty });
            }}
          >
            <option value="">{text.text(locale, "filterAll")}</option>
            <option value="active">{text.text(locale, "filterActive")}</option>
            <option value="revoked">{text.text(locale, "filterRevoked")}</option>
          </select>
          <Button type="submit" variant="outline" size="sm" disabled={loading}>
            {text.text(locale, "searchButton")}
          </Button>
        </form>

        {data && data.keys.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] border-collapse text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colKey")}</th>
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colOwner")}</th>
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colKeyStatus")}</th>
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colLastUsed")}</th>
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colCreated")}</th>
                  <th className="py-2 font-medium">{text.text(locale, "colActions")}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {data.keys.map((item) => (
                  <tr key={item.id}>
                    <td className="py-2.5 pr-3">
                      <div className="font-medium">{item.name}</div>
                      <div className="font-mono text-xs text-muted-foreground">{item.keyPrefix}…</div>
                    </td>
                    <td className="py-2.5 pr-3">
                      <div>{item.userName ?? "-"}</div>
                      <div className="text-xs text-muted-foreground">{item.userEmail ?? item.userId}</div>
                    </td>
                    <td className="py-2.5 pr-3">
                      <span className={item.status === "active" ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"}>
                        {text.text(locale, item.status === "active" ? "statusActive" : "statusRevoked")}
                      </span>
                    </td>
                    <td className="py-2.5 pr-3 text-xs text-muted-foreground">
                      {formatDateTime(item.lastUsedAt, locale, text.text(locale, "neverUsed"))}
                    </td>
                    <td className="py-2.5 pr-3 text-xs text-muted-foreground">
                      <div>{formatDateTime(item.createdAt, locale, "-")}</div>
                      <div>{formatDateTime(item.expiresAt, locale, text.text(locale, "neverExpires"))}</div>
                    </td>
                    <td className="py-2.5">
                      {item.status === "active" ? (
                        <div className="flex items-center gap-2">
                          <Input
                            className="h-8 w-44 text-xs"
                            placeholder={text.text(locale, "revokeReasonPlaceholder")}
                            value={revokeReasons[item.id] ?? ""}
                            onChange={(event) => setRevokeReasons((prev) => ({ ...prev, [item.id]: event.target.value }))}
                          />
                          <Button
                            variant="destructive"
                            size="sm"
                            disabled={revokingId === item.id || !(revokeReasons[item.id] ?? "").trim()}
                            onClick={() => void revokeKey(item.id)}
                          >
                            {text.text(locale, revokingId === item.id ? "revoking" : "revokeButton")}
                          </Button>
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {formatDateTime(item.revokedAt, locale, "-")}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{text.text(locale, "emptyKeys")}</p>
        )}
      </section>

      <section className="space-y-3 rounded-xl border bg-card p-4 sm:p-6">
        <h2 className="text-base font-semibold">{text.text(locale, "sectionAudit")}</h2>
        {data && data.recentAudit.length > 0 ? (
          <ul className="divide-y text-sm">
            {data.recentAudit.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                <div>
                  <span className="font-medium">
                    {text.text(locale, entry.action === "mcp_key_revoke" ? "auditKeyRevoke" : "auditPolicyUpdate")}
                  </span>
                  <span className="ml-2 font-mono text-xs text-muted-foreground">{entry.target}</span>
                  <p className="text-xs text-muted-foreground">{entry.reason}</p>
                </div>
                <div className="text-right text-xs text-muted-foreground">
                  <div>{entry.actorEmail ?? entry.actorId ?? "-"}</div>
                  <div>{formatDateTime(entry.createdAt, locale, "-")}</div>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{text.text(locale, "emptyAudit")}</p>
        )}
      </section>

      {draft && dirty && (
        <form
          role="region"
          aria-label={text.text(locale, "savePolicy")}
          className="sticky bottom-4 z-20 flex flex-wrap items-center gap-3 rounded-xl border border-amber-500/40 bg-card/95 p-3.5 shadow-lg backdrop-blur"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && reason.trim()) void savePolicy();
          }}
        >
          <span className="inline-flex items-center rounded-md bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-700 dark:text-amber-300">
            {text.text(locale, "unsavedHint")}
          </span>
          <Input
            aria-label={text.text(locale, "changeReason")}
            className="h-9 min-w-[220px] flex-1 bg-background text-sm"
            disabled={busy}
            placeholder={text.text(locale, "changeReasonPlaceholder")}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={discardDraftChanges}>
              {text.text(locale, "discardChanges")}
            </Button>
            <Button type="submit" size="sm" disabled={busy || !reason.trim()}>
              {text.text(locale, busy ? "saving" : "savePolicy")}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
