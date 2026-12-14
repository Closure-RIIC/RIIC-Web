import { Decimal } from "decimal.js";
import { findModelRate, priceModelCall, tokenPoints, type RatePolicy } from "./rate-policy.ts";

export type AgentTokenUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
};

/**
 * Aggregates optional cache-write token counts across AI SDK steps.
 * Returns undefined when no step reports cache-write usage or any step omits it.
 */
export function sumAgentCacheWriteTokens(
  steps: Array<{
    inputTokens?: number;
    inputTokenDetails?: { cacheWriteTokens?: number; cacheReadTokens?: number };
    raw?: unknown;
  }>,
): number | undefined {
  if (steps.length === 0) return undefined;
  let total = 0;
  let missing = false;
  for (const step of steps) {
    let count = step.inputTokenDetails?.cacheWriteTokens;
    if (count === undefined && step.raw && typeof step.raw === "object" && !Array.isArray(step.raw)) {
      const raw = step.raw as Record<string, unknown>;
      const details = raw.prompt_tokens_details;
      const anthropic = typeof raw.cache_creation_input_tokens === "number" ? raw.cache_creation_input_tokens : undefined;
      const compatible = details && typeof details === "object" && !Array.isArray(details)
        && typeof (details as Record<string, unknown>).cache_write_tokens === "number"
        ? (details as Record<string, unknown>).cache_write_tokens as number
        : undefined;
      count = anthropic ?? compatible;
    }
    if (count === undefined) {
      missing = true;
      continue;
    }
    if (
      !Number.isSafeInteger(count)
      || count < 0
      || count > 2_147_483_647
      || (step.inputTokens !== undefined && count > step.inputTokens - (step.inputTokenDetails?.cacheReadTokens ?? 0))
    ) {
      throw new Error("Invalid cache-write usage");
    }
    total += count;
  }
  if (!Number.isSafeInteger(total) || total > 2_147_483_647) {
    throw new Error("Invalid cache-write usage");
  }
  return missing ? undefined : total;
}

export function calculateAgentTokenCost(
  policy: RatePolicy,
  provider: string,
  model: string,
  usage: AgentTokenUsage,
  at = new Date(),
) {
  if (usage.inputTokens === undefined || usage.outputTokens === undefined) {
    throw new Error("Unmeasured token usage");
  }
  const measured = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedInputTokens: usage.cachedInputTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens,
  };
  const rate = findModelRate(policy, provider, model);
  const cost = priceModelCall(policy, provider, model, measured, at);
  const billedCacheWrite = rate.cacheWrite !== undefined ? (measured.cacheWriteTokens ?? 0) : 0;
  return {
    provider,
    model,
    source: `${provider}/${model}`,
    sourceCurrency: rate.currency,
    pricingTier: cost.pricingTier,
    ...measured,
    uncachedInputTokens: measured.inputTokens - measured.cachedInputTokens - billedCacheWrite,
    cacheHitRate: measured.inputTokens > 0 ? measured.cachedInputTokens / measured.inputTokens : 0,
    providerCostRmbFen: new Decimal(cost.upstreamRmb).mul(100).toDecimalPlaces(10).toNumber(),
    chargedCostRmbFen: new Decimal(cost.chargedRmb).mul(100).toDecimalPlaces(10).toNumber(),
    chargedPoints: tokenPoints(policy, [cost.chargedRmb]),
  };
}
