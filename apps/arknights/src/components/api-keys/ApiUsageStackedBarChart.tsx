"use client";

import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";

export const USAGE_BAR_PALETTE = [
  { light: "oklch(0.56 0.21 258)", dark: "oklch(0.68 0.19 258)" },
  { light: "oklch(0.54 0.18 286)", dark: "oklch(0.70 0.17 286)" },
  { light: "oklch(0.60 0.15 198)", dark: "oklch(0.72 0.14 198)" },
  { light: "oklch(0.58 0.15 156)", dark: "oklch(0.72 0.14 156)" },
  { light: "oklch(0.66 0.16 74)", dark: "oklch(0.76 0.15 74)" },
  { light: "oklch(0.60 0.19 22)", dark: "oklch(0.72 0.17 24)" },
  { light: "oklch(0.56 0.03 250)", dark: "oklch(0.66 0.03 250)" },
] as const;

export interface StackedBarSeriesItem {
  id: string;
  label: string;
}

export interface ApiUsageStackedBarChartProps {
  data: Array<Record<string, string | number>>;
  series: StackedBarSeriesItem[];
  unitSuffix: string;
  allowDecimals?: boolean;
  emptyLabel: string;
  dataAttr?: string;
}

function formatShortDay(bucket: string): string {
  const spaceIdx = bucket.indexOf(" ");
  if (spaceIdx > 0) {
    return bucket.slice(spaceIdx + 1);
  }
  const parts = bucket.split("-");
  if (parts.length !== 3) return bucket;
  const month = Number.parseInt(parts[1], 10);
  const day = Number.parseInt(parts[2], 10);
  if (!Number.isFinite(month) || !Number.isFinite(day)) return bucket;
  return `${month}/${day}`;
}

export function ApiUsageStackedBarChart({
  data,
  series,
  unitSuffix,
  allowDecimals = true,
  emptyLabel,
  dataAttr,
}: ApiUsageStackedBarChartProps) {
  const hasAnyValue = data.some((row) => Number(row.total ?? 0) > 0);
  const safeSeries = series.map((item, index) => ({
    ...item,
    safeKey: `s${index}`,
    color: USAGE_BAR_PALETTE[index % USAGE_BAR_PALETTE.length],
  }));

  const config: ChartConfig = {};
  for (const item of safeSeries) {
    config[item.safeKey] = {
      label: item.label,
      theme: { light: item.color.light, dark: item.color.dark },
    };
  }

  const normalizedData = data.map((row) => {
    const next: Record<string, string | number> = {
      day: String(row.day ?? ""),
      total: Number(row.total ?? 0),
    };
    for (const item of safeSeries) {
      next[item.safeKey] = Number(row[item.id] ?? 0);
    }
    return next;
  });

  if (!hasAnyValue || safeSeries.length === 0) {
    return (
      <div
        className="flex h-[260px] items-center justify-center rounded-lg border border-dashed text-sm text-muted-foreground sm:h-[300px]"
        {...(dataAttr ? { [dataAttr]: "empty" } : {})}
      >
        {emptyLabel}
      </div>
    );
  }

  return (
    <ChartContainer
      config={config}
      className="h-[260px] min-h-[260px] w-full sm:h-[300px]"
      {...(dataAttr ? { [dataAttr]: "ready" } : {})}
    >
      <BarChart accessibilityLayer data={normalizedData} margin={{ left: 4, right: 8, top: 12, bottom: 0 }} maxBarSize={24}>
        <CartesianGrid vertical={false} strokeDasharray="3 4" />
        <XAxis
          dataKey="day"
          axisLine={false}
          tickLine={false}
          tickMargin={10}
          minTickGap={22}
          tickFormatter={(value: string) => formatShortDay(String(value))}
        />
        <YAxis
          allowDecimals={allowDecimals}
          axisLine={false}
          tickLine={false}
          tickMargin={8}
          width={42}
        />
        <ChartTooltip
          cursor={{ fill: "color-mix(in oklch, var(--muted) 55%, transparent)" }}
          content={(
            <ChartTooltipContent
              indicator="dot"
              labelFormatter={(value) => String(value)}
              formatter={(val, name) => {
                const label = config[String(name)]?.label ?? String(name);
                const formatted = typeof val === "number"
                  ? (allowDecimals ? Number(val.toFixed(4)).toString() : String(Math.round(val)))
                  : String(val);
                return (
                  <div className="flex w-full items-center justify-between gap-4">
                    <span className="text-muted-foreground">{label}</span>
                    <span className="font-mono font-medium tabular-nums text-foreground">
                      {formatted}{unitSuffix ? ` ${unitSuffix}` : ""}
                    </span>
                  </div>
                );
              }}
            />
          )}
        />
        <ChartLegend content={<ChartLegendContent />} />
        {safeSeries.map((item, index) => (
          <Bar
            key={item.safeKey}
            dataKey={item.safeKey}
            stackId="usage"
            fill={`var(--color-${item.safeKey})`}
            radius={index === safeSeries.length - 1 ? [4, 4, 0, 0] : [0, 0, 0, 0]}
            isAnimationActive={false}
          />
        ))}
      </BarChart>
    </ChartContainer>
  );
}
