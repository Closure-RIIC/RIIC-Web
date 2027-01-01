"use client";

import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import type AdminApiMessages from "../../../../messages/zh-CN/Admin_api_console.json";
const text = createLocalizer<typeof AdminApiMessages>("Admin_api_console");

import { CartesianGrid, Line, LineChart, ReferenceLine, XAxis, YAxis } from "recharts";
import { useLocale } from "use-intl";
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import type { McpMetricRange } from "@/mcp-policy";

export interface AdminMcpChartPoint {
  bucketStartedAt: string;
  peakConcurrent: number;
  requestCount: number;
  rejectedCount: number;
  errorCount: number;
}

export interface AdminApiMetricsChartProps {
  series: AdminMcpChartPoint[];
  range: McpMetricRange;
  limitReference: number | null;
  showPeak: boolean;
  showRequests: boolean;
  showRejected: boolean;
}

function formatAxisTime(iso: string, range: McpMetricRange, locale: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  if (range === "1h" || range === "24h") {
    return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(date);
  }
  if (range === "7d") {
    return new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", hour: "2-digit" }).format(date);
  }
  return new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" }).format(date);
}

function formatTooltipTime(iso: string, range: McpMetricRange, locale: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  if (range === "30d") {
    return new Intl.DateTimeFormat(locale, { year: "numeric", month: "numeric", day: "numeric" }).format(date);
  }
  return new Intl.DateTimeFormat(locale, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function AdminApiMetricsChart({
  series,
  range,
  limitReference,
  showPeak,
  showRequests,
  showRejected,
}: AdminApiMetricsChartProps) {
  const locale = useLocale();
  const config: ChartConfig = {
    peakConcurrent: {
      label: text.text(locale, "chartSeriesPeak"),
      theme: {
        light: "oklch(0.55 0.18 250)",
        dark: "oklch(0.72 0.16 245)",
      },
    },
    requestCount: {
      label: text.text(locale, "chartSeriesRequests"),
      theme: {
        light: "oklch(0.58 0.14 166)",
        dark: "oklch(0.72 0.13 166)",
      },
    },
    rejectedCount: {
      label: text.text(locale, "chartSeriesRejected"),
      theme: {
        light: "oklch(0.62 0.2 28)",
        dark: "oklch(0.72 0.17 30)",
      },
    },
  };

  const maxPeak = series.reduce((max, item) => Math.max(max, item.peakConcurrent), 0);
  const concurrencyCeiling = Math.max(
    1,
    maxPeak,
    limitReference ?? 0,
  );
  const showVolumeAxis = showRequests || showRejected;

  return (
    <ChartContainer
      config={config}
      className="h-[280px] min-h-[280px] w-full sm:h-[320px]"
      data-admin-api-metrics-chart
    >
      <LineChart accessibilityLayer data={series} margin={{ left: 4, right: 8, top: 12, bottom: 0 }}>
        <CartesianGrid vertical={false} strokeDasharray="3 4" />
        <XAxis
          dataKey="bucketStartedAt"
          axisLine={false}
          tickLine={false}
          tickMargin={10}
          minTickGap={28}
          tickFormatter={(value: string) => formatAxisTime(value, range, locale)}
        />
        <YAxis
          yAxisId="concurrency"
          orientation="left"
          allowDecimals={false}
          domain={[0, Math.ceil(concurrencyCeiling * 1.15)]}
          axisLine={false}
          tickLine={false}
          tickMargin={8}
          width={34}
        />
        {showVolumeAxis && (
          <YAxis
            yAxisId="volume"
            orientation="right"
            allowDecimals={false}
            axisLine={false}
            tickLine={false}
            tickMargin={8}
            width={40}
          />
        )}
        <ChartTooltip
          cursor={{ stroke: "var(--border)", strokeDasharray: "3 3" }}
          content={(
            <ChartTooltipContent
              indicator="line"
              labelFormatter={(value) => formatTooltipTime(String(value), range, locale)}
            />
          )}
        />
        <ChartLegend content={<ChartLegendContent />} />
        {showPeak && limitReference !== null && (
          <ReferenceLine
            yAxisId="concurrency"
            y={limitReference}
            stroke="oklch(0.62 0.2 24)"
            strokeDasharray="4 4"
            label={{
              value: text.text(locale, "chartLimitRef", { limit: limitReference }),
              position: "insideTopRight",
              fill: "oklch(0.62 0.2 24)",
              fontSize: 11,
            }}
          />
        )}
        {showPeak && (
          <Line
            yAxisId="concurrency"
            dataKey="peakConcurrent"
            type="monotone"
            stroke="var(--color-peakConcurrent)"
            strokeWidth={2.2}
            dot={false}
            activeDot={{ r: 4 }}
            isAnimationActive={false}
          />
        )}
        {showRequests && (
          <Line
            yAxisId="volume"
            dataKey="requestCount"
            type="monotone"
            stroke="var(--color-requestCount)"
            strokeWidth={1.8}
            dot={false}
            activeDot={{ r: 4 }}
            isAnimationActive={false}
          />
        )}
        {showRejected && (
          <Line
            yAxisId="volume"
            dataKey="rejectedCount"
            type="monotone"
            stroke="var(--color-rejectedCount)"
            strokeWidth={1.8}
            strokeDasharray="3 2"
            dot={false}
            activeDot={{ r: 4 }}
            isAnimationActive={false}
          />
        )}
      </LineChart>
    </ChartContainer>
  );
}
