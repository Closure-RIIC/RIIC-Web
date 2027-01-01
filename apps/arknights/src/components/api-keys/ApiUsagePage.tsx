"use client";

import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { ClientOnly, Link } from "@tanstack/react-router";
import { ArrowLeft, BookOpen, Calendar, ChevronDown, Download } from "lucide-react";
import { useLocale } from "use-intl";
import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import { requestAccountSignIn } from "@riic/shell/account-sign-in";
import type Messages from "../../../messages/zh-CN/AK_components_api_keys_ApiUsagePage.json";
import { formatPoints } from "@/billing-points";
import { SetupActionButton } from "@/components/setup/SetupActionButton";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useFeatureAccess } from "@/components/workbench/FeatureAccessProvider";
import { WorkbenchCard } from "@/components/workbench/WorkbenchCard";
import { WorkbenchPageHeading } from "@/components/workbench/WorkbenchPageHeading";
import { MCP_TOOL_CATALOG } from "@/mcp-policy";
import { useWebsiteSession } from "@/website-session";
import billing from "@/components/billing/BillingPrototype.module.css";
import {
  readUserMcpApiKeysAccess,
  readUserMcpApiUsage,
  type ApiUsageRange,
  type UserMcpApiKeysAccess,
  type UserMcpApiUsage,
} from "./api-keys-client";

const LazyStackedBarChart = lazy(() =>
  import("./ApiUsageStackedBarChart").then((module) => ({ default: module.ApiUsageStackedBarChart })),
);

const text = createLocalizer<typeof Messages>("AK_components_api_keys_ApiUsagePage");
const OTHER_SERIES_ID = "__other__";

function defaultShanghaiCustomDates(): { startDate: string; endDate: string } {
  const shNow = new Date(Date.now() + 8 * 3_600_000);
  const fmt = (d: Date) =>
    `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  return {
    startDate: fmt(new Date(shNow.getTime() - 6 * 86_400_000)),
    endDate: fmt(shNow),
  };
}

function escapeCsvCell(value: string | number): string {
  const str = String(value);
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, "\"\"")}"` : str;
}

export function ApiUsagePage() {
  const locale = useLocale();
  const { data: session, isPending } = useWebsiteSession();
  const features = useFeatureAccess();

  return (
    <section
      className={`${billing.page} grid min-w-0 w-full content-start gap-4 pt-2 pb-8 md:gap-6 md:pt-5`}
      data-api-usage-page
    >
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <WorkbenchPageHeading page="api-keys" accentColor="var(--billing-highlight)">
            {text.text(locale, "title")}
          </WorkbenchPageHeading>
          <p className="mt-2 text-sm text-muted-foreground">{text.text(locale, "subtitle")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <SetupActionButton
            nativeButton={false}
            variant="outline"
            className="!min-w-0"
            render={<Link to="/api-keys" />}
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            {text.text(locale, "backToKeys")}
          </SetupActionButton>
          <SetupActionButton
            nativeButton={false}
            variant="outline"
            className="!min-w-0"
            render={<Link to="/api-keys/docs" />}
          >
            <BookOpen className="size-3.5" aria-hidden="true" />
            {text.text(locale, "docsLink")}
          </SetupActionButton>
        </div>
      </header>
      {isPending ? (
        <p role="status" className="py-8 text-center text-sm text-muted-foreground">
          {text.text(locale, "loading")}
        </p>
      ) : (
        <ApiUsageContent
          key={session?.user.id ?? "guest"}
          signedIn={Boolean(session)}
          billingEnabled={features.billing}
        />
      )}
    </section>
  );
}

function ApiUsageContent({ signedIn, billingEnabled }: { signedIn: boolean; billingEnabled: boolean }) {
  const locale = useLocale();
  const [access, setAccess] = useState<UserMcpApiKeysAccess | null>(null);
  const [usage, setUsage] = useState<UserMcpApiUsage | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  const [range, setRange] = useState<ApiUsageRange>("30d");
  const [customDates, setCustomDates] = useState<{ startDate: string; endDate: string }>(() => defaultShanghaiCustomDates());
  const [toolFilter, setToolFilter] = useState("");
  const [keyFilter, setKeyFilter] = useState("");
  const [groupBy, setGroupBy] = useState<"tool" | "key">("tool");
  const [metric, setMetric] = useState<"points" | "calls">("points");
  const customRangeInvalid = range === "custom"
    && (!customDates.startDate || !customDates.endDate || customDates.startDate > customDates.endDate);

  const reload = useCallback(async (signal?: AbortSignal) => {
    if (customRangeInvalid) return;
    setLoading(true);
    setFailed(false);
    try {
      const nextAccess = await readUserMcpApiKeysAccess(signal);
      if (signal?.aborted) return;
      setAccess(nextAccess);
      if (signedIn && nextAccess.visible && nextAccess.accessMode !== "disabled") {
        const nextUsage = await readUserMcpApiUsage(
          {
            range,
            startDate: range === "custom" ? customDates.startDate : undefined,
            endDate: range === "custom" ? customDates.endDate : undefined,
            tool: toolFilter || undefined,
            keyId: keyFilter || undefined,
          },
          signal,
        );
        if (signal?.aborted) return;
        setUsage(nextUsage);
      } else {
        setUsage(null);
      }
    } catch {
      if (!signal?.aborted) setFailed(true);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [customDates.endDate, customDates.startDate, customRangeInvalid, keyFilter, range, signedIn, toolFilter]);

  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);

  const activeDaily = useMemo(() => {
    if (!usage) return { series: [], data: [] };
    const source = groupBy === "tool" ? usage.dailyByTool : usage.dailyByKey;
    const otherLabel = text.text(locale, "seriesOther");
    const deletedTag = text.text(locale, "deletedTag");
    const keyMap = new Map(usage.byKey.map((k) => [k.keyId, k]));
    const series = source.series.map((item) => {
      if (item.id === OTHER_SERIES_ID) return { id: item.id, label: otherLabel };
      if (groupBy === "tool") {
        return { id: item.id, label: locale === "en" ? (item.subLabel ?? item.label) : item.label };
      }
      const meta = keyMap.get(item.id);
      return {
        id: item.id,
        label: meta?.deleted ? `${item.label} (${deletedTag})` : item.label,
      };
    });
    return {
      series,
      data: metric === "points" ? source.points : source.calls,
    };
  }, [groupBy, locale, metric, usage]);

  function handleExportCsv() {
    if (!usage) return;
    const lines: string[] = [];
    const header = [
      text.text(locale, "csvDate"),
      text.text(locale, "csvDimension"),
      text.text(locale, "csvPoints"),
      text.text(locale, "csvCalls"),
    ];
    lines.push(header.map(escapeCsvCell).join(","));
    const source = groupBy === "tool" ? usage.dailyByTool : usage.dailyByKey;
    const seriesLabelMap = new Map(activeDaily.series.map((s) => [s.id, s.label]));
    for (let i = 0; i < source.points.length; i += 1) {
      const pRow = source.points[i];
      const cRow = source.calls[i];
      const day = String(pRow.day ?? "");
      for (const s of source.series) {
        const pts = Number(pRow[s.id] ?? 0);
        const calls = Number(cRow?.[s.id] ?? 0);
        if (pts <= 0 && calls <= 0) continue;
        lines.push([
          day,
          seriesLabelMap.get(s.id) ?? s.label,
          pts,
          calls,
        ].map(escapeCsvCell).join(","));
      }
    }
    const blob = new Blob([`\uFEFF${lines.join("\r\n")}`], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `riic-api-usage-${usage.range}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  if (failed) {
    return (
      <WorkbenchCard>
        <p role="alert" className="text-sm text-destructive">{text.text(locale, "unavailable")}</p>
        <SetupActionButton variant="outline" className="mt-4" onClick={() => void reload()}>
          {text.text(locale, "retry")}
        </SetupActionButton>
      </WorkbenchCard>
    );
  }

  if (loading && !access) {
    return (
      <p role="status" className="py-8 text-center text-sm text-muted-foreground">
        {text.text(locale, "loading")}
      </p>
    );
  }

  if (!access || access.accessMode === "disabled") {
    return (
      <WorkbenchCard data-api-usage-disabled>
        <h2 className="text-sm font-semibold">{text.text(locale, "disabledTitle")}</h2>
        <p className={`${billing.caption} mt-2`}>{text.text(locale, "disabledDescription")}</p>
      </WorkbenchCard>
    );
  }

  if (!signedIn) {
    return (
      <WorkbenchCard data-api-usage-sign-in>
        <h2 className="text-sm font-semibold">{text.text(locale, "signInTitle")}</h2>
        <p className={`${billing.caption} mt-2`}>{text.text(locale, "signInDescription")}</p>
        <SetupActionButton
          variant="outline"
          className="mt-5"
          onClick={(event) => requestAccountSignIn(event.currentTarget)}
        >
          {text.text(locale, "signInButton")}
        </SetupActionButton>
      </WorkbenchCard>
    );
  }

  if (!access.visible) {
    return (
      <WorkbenchCard data-api-usage-restricted>
        <h2 className="text-sm font-semibold">{text.text(locale, "adminOnlyTitle")}</h2>
        <p className={`${billing.caption} mt-2`}>{text.text(locale, "adminOnlyDescription")}</p>
      </WorkbenchCard>
    );
  }

  const wallet = usage?.wallet ?? access.wallet;
  const lifetime = usage?.lifetime ?? { totalPoints: 0, totalCalls: 0, paidCalls: 0, freeCalls: 0 };
  const summary = usage?.summary ?? { totalPoints: 0, totalCalls: 0, paidCalls: 0, freeCalls: 0 };
  const hasActiveFilters = Boolean(toolFilter || keyFilter);

  return (
    <>
      <div className="grid gap-4 md:grid-cols-2">
        <WorkbenchCard className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs font-medium text-muted-foreground">{text.text(locale, "cardBalanceTitle")}</p>
              {wallet && (
                <span className="rounded-full border border-border/70 bg-muted/60 px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums">
                  {text.text(locale, "balanceBreakdown", {
                    paid: formatPoints(wallet.paidPoints),
                    monthly: formatPoints(wallet.monthlyPoints),
                  })}
                </span>
              )}
            </div>
            <div className="mt-2 flex items-baseline gap-1.5">
              <span className="text-3xl font-semibold tracking-tight tabular-nums">
                {wallet ? formatPoints(wallet.totalPoints) : "0"}
              </span>
              <span className="text-sm text-muted-foreground">{text.text(locale, "pointsUnit")}</span>
            </div>
          </div>
          {billingEnabled && (
            <Button
              nativeButton={false}
              className="h-10 rounded-full px-5"
              render={<Link to="/billing" />}
            >
              {text.text(locale, "topUpButton")}
            </Button>
          )}
        </WorkbenchCard>

        <WorkbenchCard>
          <p className="text-xs font-medium text-muted-foreground">{text.text(locale, "cardLifetimeTitle")}</p>
          <div className="mt-2 flex items-baseline gap-1.5">
            <span className="text-3xl font-semibold tracking-tight tabular-nums">
              {formatPoints(lifetime.totalPoints)}
            </span>
            <span className="text-sm text-muted-foreground">{text.text(locale, "pointsUnit")}</span>
          </div>
          <p className="mt-2 text-xs text-muted-foreground tabular-nums">
            {text.text(locale, "lifetimeCallsHint", {
              total: lifetime.totalCalls,
              paid: lifetime.paidCalls,
            })}
          </p>
        </WorkbenchCard>
      </div>

      <div className="border-t border-border/70 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <label className="relative inline-flex items-center">
              <span className="pointer-events-none absolute left-3.5 text-xs text-muted-foreground">
                {text.text(locale, "filterRange")}
              </span>
              <select
                aria-label={text.text(locale, "filterRange")}
                className="h-9 appearance-none rounded-full border border-border bg-background pl-[4.75rem] pr-8 text-xs font-medium transition-colors outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
                value={range}
                onChange={(event) => setRange(event.target.value as ApiUsageRange)}
              >
                <option value="today">{text.text(locale, "rangeToday")}</option>
                <option value="yesterday">{text.text(locale, "rangeYesterday")}</option>
                <option value="7d">{text.text(locale, "range7d")}</option>
                <option value="30d">{text.text(locale, "range30d")}</option>
                <option value="this_month">{text.text(locale, "rangeThisMonth")}</option>
                <option value="last_month">{text.text(locale, "rangeLastMonth")}</option>
                <option value="custom">{text.text(locale, "rangeCustom")}</option>
              </select>
              <ChevronDown className="pointer-events-none absolute right-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
            </label>

            {range === "custom" && (
              <div className="inline-flex flex-wrap items-center gap-1.5">
                <div className="relative inline-flex items-center">
                  <input
                    type="date"
                    aria-label={text.text(locale, "customStartDate")}
                    className="relative h-9 cursor-pointer rounded-full border border-border bg-background pl-3.5 pr-9 text-xs font-medium outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:inset-0 [&::-webkit-calendar-picker-indicator]:h-full [&::-webkit-calendar-picker-indicator]:w-full [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-0"
                    value={customDates.startDate}
                    max={customDates.endDate || undefined}
                    onChange={(event) => setCustomDates((prev) => ({ ...prev, startDate: event.target.value }))}
                  />
                  <Calendar className="pointer-events-none absolute right-3 size-3.5 text-muted-foreground" aria-hidden="true" />
                </div>
                <span className="text-xs text-muted-foreground">–</span>
                <div className="relative inline-flex items-center">
                  <input
                    type="date"
                    aria-label={text.text(locale, "customEndDate")}
                    className="relative h-9 cursor-pointer rounded-full border border-border bg-background pl-3.5 pr-9 text-xs font-medium outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:inset-0 [&::-webkit-calendar-picker-indicator]:h-full [&::-webkit-calendar-picker-indicator]:w-full [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-0"
                    value={customDates.endDate}
                    min={customDates.startDate || undefined}
                    onChange={(event) => setCustomDates((prev) => ({ ...prev, endDate: event.target.value }))}
                  />
                  <Calendar className="pointer-events-none absolute right-3 size-3.5 text-muted-foreground" aria-hidden="true" />
                </div>
                {customRangeInvalid && (
                  <span role="alert" className="text-xs text-destructive">
                    {text.text(locale, "customInvalidRange")}
                  </span>
                )}
              </div>
            )}

            <label className="relative inline-flex items-center">
              <span className="pointer-events-none absolute left-3.5 text-xs text-muted-foreground">
                {text.text(locale, "filterTool")}
              </span>
              <select
                aria-label={text.text(locale, "filterTool")}
                className="h-9 max-w-[230px] appearance-none rounded-full border border-border bg-background pl-[4.75rem] pr-8 text-xs font-medium transition-colors outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
                value={toolFilter}
                onChange={(event) => setToolFilter(event.target.value)}
              >
                <option value="">{text.text(locale, "filterAll")}</option>
                {MCP_TOOL_CATALOG.map((tool) => (
                  <option key={tool.name} value={tool.name}>
                    {locale === "en" ? tool.titleEn : tool.titleZh}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
            </label>

            <label className="relative inline-flex items-center">
              <span className="pointer-events-none absolute left-3.5 text-xs text-muted-foreground">
                {text.text(locale, "filterKey")}
              </span>
              <select
                aria-label={text.text(locale, "filterKey")}
                className="h-9 max-w-[240px] appearance-none rounded-full border border-border bg-background pl-[4.5rem] pr-8 text-xs font-medium transition-colors outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
                value={keyFilter}
                onChange={(event) => setKeyFilter(event.target.value)}
              >
                <option value="">{text.text(locale, "filterAll")}</option>
                {(usage?.availableKeys ?? []).map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.deleted
                      ? `${item.name} (${text.text(locale, "deletedTag")})`
                      : item.name}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
            </label>

            {hasActiveFilters && (
              <button
                type="button"
                className="px-1 text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
                onClick={() => {
                  setToolFilter("");
                  setKeyFilter("");
                }}
              >
                {text.text(locale, "clearFilters")}
              </button>
            )}
          </div>

          <Button
            type="button"
            variant="outline"
            className="h-9 rounded-full px-4 text-xs"
            disabled={!usage || summary.totalCalls === 0}
            onClick={handleExportCsv}
          >
            <Download className="mr-1.5 size-3.5" aria-hidden="true" />
            {text.text(locale, "exportCsv")}
          </Button>
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <WorkbenchCard>
          <p className="text-xs font-medium text-muted-foreground">{text.text(locale, "periodPointsTitle")}</p>
          <div className="mt-2 flex items-baseline gap-1.5">
            <span className="text-2xl font-semibold tracking-tight tabular-nums">
              {formatPoints(summary.totalPoints)}
            </span>
            <span className="text-xs text-muted-foreground">{text.text(locale, "pointsUnit")}</span>
          </div>
        </WorkbenchCard>

        <WorkbenchCard>
          <p className="text-xs font-medium text-muted-foreground">{text.text(locale, "periodCallsTitle")}</p>
          <div className="mt-2 flex items-baseline gap-1.5">
            <span className="text-2xl font-semibold tracking-tight tabular-nums">
              {summary.totalCalls.toLocaleString(locale)}
            </span>
            <span className="text-xs text-muted-foreground">{text.text(locale, "callsUnit")}</span>
          </div>
        </WorkbenchCard>

        <WorkbenchCard>
          <p className="text-xs font-medium text-muted-foreground">{text.text(locale, "periodSplitTitle")}</p>
          <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="text-lg font-semibold tracking-tight tabular-nums">
              {text.text(locale, "paidCallsValue", { count: summary.paidCalls.toLocaleString(locale) })}
            </span>
            <span className="text-sm text-muted-foreground tabular-nums">
              {text.text(locale, "freeCallsValue", { count: summary.freeCalls.toLocaleString(locale) })}
            </span>
          </div>
        </WorkbenchCard>
      </div>

      <WorkbenchCard className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-2.5">
            <h2 className="text-sm font-semibold">
              {text.text(locale, metric === "points" ? "chartTitlePoints" : "chartTitleCalls")}
            </h2>
            <span className="font-mono text-sm font-medium text-muted-foreground tabular-nums">
              {metric === "points"
                ? `${formatPoints(summary.totalPoints)} ${text.text(locale, "pointsUnit")}`
                : `${summary.totalCalls.toLocaleString(locale)} ${text.text(locale, "callsUnit")}`}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-full border border-border bg-muted/50 p-0.5 text-xs">
              <button
                type="button"
                className={`rounded-full px-3 py-1 font-medium transition-colors ${
                  metric === "points" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => setMetric("points")}
              >
                {text.text(locale, "metricPoints")}
              </button>
              <button
                type="button"
                className={`rounded-full px-3 py-1 font-medium transition-colors ${
                  metric === "calls" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => setMetric("calls")}
              >
                {text.text(locale, "metricCalls")}
              </button>
            </div>

            <div className="inline-flex rounded-full border border-border bg-muted/50 p-0.5 text-xs">
              <button
                type="button"
                className={`rounded-full px-3 py-1 font-medium transition-colors ${
                  groupBy === "tool" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => setGroupBy("tool")}
              >
                {text.text(locale, "groupByTool")}
              </button>
              <button
                type="button"
                className={`rounded-full px-3 py-1 font-medium transition-colors ${
                  groupBy === "key" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => setGroupBy("key")}
              >
                {text.text(locale, "groupByKey")}
              </button>
            </div>
          </div>
        </div>

        {loading && !usage ? (
          <Skeleton className="h-[260px] w-full rounded-lg sm:h-[300px]" />
        ) : (
          <ClientOnly fallback={<Skeleton className="h-[260px] w-full rounded-lg sm:h-[300px]" />}>
            <Suspense fallback={<Skeleton className="h-[260px] w-full rounded-lg sm:h-[300px]" />}>
              <LazyStackedBarChart
                data={activeDaily.data}
                series={activeDaily.series}
                unitSuffix={text.text(locale, metric === "points" ? "pointsUnit" : "callsUnit")}
                allowDecimals={metric === "points"}
                emptyLabel={text.text(locale, "chartEmpty")}
                dataAttr="data-user-api-usage-chart"
              />
            </Suspense>
          </ClientOnly>
        )}
      </WorkbenchCard>

      <WorkbenchCard>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">
              {text.text(locale, groupBy === "tool" ? "breakdownByToolTitle" : "breakdownByKeyTitle")}
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">{text.text(locale, "breakdownHint")}</p>
          </div>
        </div>

        {groupBy === "tool" ? (
          (usage?.byTool.length ?? 0) === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">{text.text(locale, "breakdownEmpty")}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[620px] border-collapse text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">{text.text(locale, "colTool")}</th>
                    <th className="py-2 pr-3 font-medium">{text.text(locale, "colCalls")}</th>
                    <th className="py-2 pr-3 font-medium">{text.text(locale, "colPaidFree")}</th>
                    <th className="py-2 pr-3 font-medium">{text.text(locale, "colPoints")}</th>
                    <th className="py-2 font-medium">{text.text(locale, "colShare")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {(usage?.byTool ?? []).map((item) => {
                    const share = summary.totalPoints > 0
                      ? (item.points / summary.totalPoints) * 100
                      : summary.totalCalls > 0
                        ? (item.calls / summary.totalCalls) * 100
                        : 0;
                    return (
                      <tr key={item.toolName}>
                        <td className="py-3 pr-3">
                          <div className="font-medium">{locale === "en" ? item.titleEn : item.titleZh}</div>
                          <div className="font-mono text-xs text-muted-foreground">{item.toolName}</div>
                        </td>
                        <td className="py-3 pr-3 tabular-nums">{item.calls.toLocaleString(locale)}</td>
                        <td className="py-3 pr-3 text-xs text-muted-foreground tabular-nums">
                          {text.text(locale, "paidFreeCell", { paid: item.paidCalls, free: item.freeCalls })}
                        </td>
                        <td className="py-3 pr-3 font-medium tabular-nums">
                          {formatPoints(item.points)} {text.text(locale, "pointsUnit")}
                        </td>
                        <td className="py-3">
                          <div className="flex items-center gap-2">
                            <div className="h-2 w-24 overflow-hidden rounded-full bg-muted">
                              <div
                                className="h-full rounded-full bg-primary"
                                style={{ width: `${Math.min(100, Math.max(share > 0 ? 4 : 0, share))}%` }}
                              />
                            </div>
                            <span className="w-12 text-right text-xs text-muted-foreground tabular-nums">
                              {share.toFixed(1)}%
                            </span>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : (usage?.byKey.length ?? 0) === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">{text.text(locale, "breakdownEmpty")}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[620px] border-collapse text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colKey")}</th>
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colCalls")}</th>
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colPaidFree")}</th>
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colPoints")}</th>
                  <th className="py-2 font-medium">{text.text(locale, "colShare")}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {(usage?.byKey ?? []).map((item) => {
                  const share = summary.totalPoints > 0
                    ? (item.points / summary.totalPoints) * 100
                    : summary.totalCalls > 0
                      ? (item.calls / summary.totalCalls) * 100
                      : 0;
                  return (
                    <tr key={item.keyId}>
                      <td className="py-3 pr-3">
                        <div className="flex items-center gap-2 font-medium">
                          <span>{item.name}</span>
                          {item.deleted && (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
                              {text.text(locale, "deletedTag")}
                            </span>
                          )}
                        </div>
                        {item.keyPrefix && (
                          <div className="font-mono text-xs text-muted-foreground">{item.keyPrefix}…</div>
                        )}
                      </td>
                      <td className="py-3 pr-3 tabular-nums">{item.calls.toLocaleString(locale)}</td>
                      <td className="py-3 pr-3 text-xs text-muted-foreground tabular-nums">
                        {text.text(locale, "paidFreeCell", { paid: item.paidCalls, free: item.freeCalls })}
                      </td>
                      <td className="py-3 pr-3 font-medium tabular-nums">
                        {formatPoints(item.points)} {text.text(locale, "pointsUnit")}
                      </td>
                      <td className="py-3">
                        <div className="flex items-center gap-2">
                          <div className="h-2 w-24 overflow-hidden rounded-full bg-muted">
                            <div
                              className="h-full rounded-full bg-primary"
                              style={{ width: `${Math.min(100, Math.max(share > 0 ? 4 : 0, share))}%` }}
                            />
                          </div>
                          <span className="w-12 text-right text-xs text-muted-foreground tabular-nums">
                            {share.toFixed(1)}%
                          </span>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </WorkbenchCard>
    </>
  );
}
