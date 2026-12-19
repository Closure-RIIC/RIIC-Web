"use client";

import { useLocale } from "use-intl";
import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import type AdminMessages from "../../../../messages/zh-CN/Admin_billing_console.json";
import type { ModelImageUsage, RelatedModelCall } from "@/billing-model-stats";

const text = createLocalizer<typeof AdminMessages>("Admin_billing_console");
type Row = Record<string, unknown> & { image_usage?: ModelImageUsage | null };

export function ModelCallDetail({ detail }: { detail: unknown }) {
  const locale = useLocale();
  if (!detail || typeof detail !== "object") return null;
  const record = detail as Row;
  const related = record.related_call as RelatedModelCall | undefined;
  const rows: Row[] = Array.isArray(record.calls) ? record.calls : related ? [{
    id: related.id, provider: related.provider, model: related.model, input_tokens: related.inputTokens,
    cached_input_tokens: related.cachedInputTokens, cache_write_tokens: related.cacheWriteTokens, output_tokens: related.outputTokens,
    image_usage: related.imageUsage,
    upstream_rmb: related.upstreamRmb, charged_rmb: related.chargedRmb, pricing_tier: related.pricingTier,
  }] : [];
  if (!rows.length) return null;
  const show = (value: unknown) => value == null ? text.text(locale, "unknownNone") : String(value);
  const metrics = [
    ["input_tokens", "statInput"], ["cached_input_tokens", "statCachedInput"], ["cache_write_tokens", "statCacheWrite"],
    ["output_tokens", "statOutput"], ["upstream_rmb", "statCost"], ["charged_rmb", "statPriced"],
  ] as const;
  return <section className="mb-5 min-w-0 space-y-3" data-model-call-detail>
    <h3 className="text-sm font-semibold">{text.text(locale, "modelCallsDetail")}</h3>
    {related && <p className="text-xs leading-relaxed text-muted-foreground">{text.text(locale, "gatewayModelUsageHint")}</p>}
    <div className="overflow-x-auto"><table className="w-full text-left text-xs max-lg:block">
      <thead className="max-lg:sr-only"><tr>
        <th scope="col" className="p-2">{text.text(locale, "statModel")}</th>
        {metrics.map(([key, label]) => <th key={key} scope="col" className="whitespace-nowrap p-2">{text.text(locale, label)}</th>)}
      </tr></thead>
      <tbody className="max-lg:block">{rows.map(row => <tr key={String(row.id)} className="border-t max-lg:grid max-lg:grid-cols-2">
        <td className="col-span-2 min-w-0 p-2 lg:min-w-52">
          <p className="break-all font-medium">{show(row.provider)} / {show(row.model)}</p>
          <p className="mt-1 text-muted-foreground">{text.text(locale, row.pricing_tier === "long-context" ? "longContextTier" : row.pricing_tier === "base" ? "baseTier" : "unknownNone")}</p>
          {row.image_usage && <div className="mt-1 space-y-1 text-muted-foreground tabular-nums" data-model-image-usage>
            <p>{text.text(locale, "imageReservation", { count: row.image_usage.count, perImage: row.image_usage.tokensPerImage })}</p>
            <p>{row.image_usage.tokens == null
              ? text.text(locale, "imageTokensUnreported")
              : text.text(locale, "includedImageTokens", { tokens: row.image_usage.tokens })}</p>
          </div>}
        </td>
        {metrics.map(([key, label]) => <td key={key} data-label={text.text(locale, label)}
          className="min-w-0 p-2 tabular-nums max-lg:break-all max-lg:before:mb-1 max-lg:before:block max-lg:before:text-muted-foreground max-lg:before:content-[attr(data-label)] lg:whitespace-nowrap">
          {key === "cache_write_tokens" && row[key] == null ? text.text(locale, "cacheWriteNotRecorded") : show(row[key])}
        </td>)}
      </tr>)}</tbody></table></div>
  </section>;
}
