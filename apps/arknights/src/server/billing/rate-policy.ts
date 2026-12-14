import { Decimal } from "decimal.js";
import { POINT_DECIMAL_PLACES, MIN_POINT_AMOUNT } from "../../billing-points.ts";
import { POINT_VALUE_RMB, SOLVE_TOOL_POINTS } from "./config.ts";
import { roundPoints } from "./points.ts";

export const DEFAULT_MAX_OUTPUT_TOKENS = 20_480;
export const MAX_MODEL_CALL_OUTPUT_TOKENS = 131_072;
export const MAX_AGENT_MODEL_STEPS = 24;

export type RateRow = {
  input: string;
  cachedInput: string;
  cacheWrite?: string;
  output: string;
};

export type LongContextRate = RateRow & {
  /** Positive integer total-input token threshold above which this tier applies to the full call. */
  inputTokenThreshold: number;
  peak?: RateRow;
};

export type ModelRate = RateRow & {
  provider: string;
  model: string;
  currency: "RMB" | "USD";
  exchangeRate: string;
  peak?: RateRow;
  offPeakDates?: string[];
  /** Optional tiered pricing when total input tokens exceed inputTokenThreshold. */
  longContext?: LongContextRate;
};

export type RatePolicy = {
  markup: string;
  pointValueRmb: string;
  toolPoints: number;
  models: ModelRate[];
};

export type MeasuredUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens?: number;
  /** Informational subsets of the totals; never additional billable buckets. */
  reasoningTokens?: number;
  imageTokens?: number;
};

export type ModelRoute = { provider: string; model: string };
export type ModelCallBudget = ModelRoute & {
  inputTokens: number;
  maxOutputTokens: number;
  routes?: ModelRoute[];
};

export const SUPPLEMENTAL_MODEL_PROVIDER = "riic-deepseek-official";
export const SUPPLEMENTAL_MODEL_ID = "deepseek-flash";
export const OFFICIAL_DEEPSEEK_PROVIDER = SUPPLEMENTAL_MODEL_PROVIDER;
export const OFFICIAL_DEEPSEEK_MODEL = SUPPLEMENTAL_MODEL_ID;

export function supplementalModelRate(): ModelRate {
  return {
    provider: SUPPLEMENTAL_MODEL_PROVIDER,
    model: SUPPLEMENTAL_MODEL_ID,
    currency: "RMB",
    exchangeRate: "1",
    input: "1",
    cachedInput: "0.02",
    output: "4",
    peak: { input: "2", cachedInput: "0.04", output: "8" },
  };
}

export function createRatePolicyDraft(): RatePolicy {
  return {
    markup: "",
    pointValueRmb: String(POINT_VALUE_RMB),
    toolPoints: SOLVE_TOOL_POINTS,
    models: [
      {
        provider: "riic-deepseek",
        model: "deepseek-v4.1-flash",
        currency: "RMB",
        exchangeRate: "1",
        input: "1",
        cachedInput: "0.02",
        output: "4",
        peak: { input: "2", cachedInput: "0.04", output: "8" },
      },
      {
        provider: "riic-glm",
        model: "glm-5.3-flash",
        currency: "RMB",
        exchangeRate: "1",
        input: process.env.AGENT_GLM_INPUT_RMB_PER_MILLION ?? "1.08",
        cachedInput: process.env.AGENT_GLM_CACHED_INPUT_RMB_PER_MILLION ?? "0.216",
        output: process.env.AGENT_GLM_OUTPUT_RMB_PER_MILLION ?? "3.6",
      },
      supplementalModelRate(),
    ],
  };
}

export function defaultRatePolicy(markup: string): RatePolicy {
  return parseRatePolicy({ ...createRatePolicyDraft(), markup });
}

function validateDecimalRate(value: unknown, positive = false) {
  if (typeof value !== "string" || !/^\d{1,7}(\.\d{1,8})?$/.test(value) || (positive && new Decimal(value).lte(0))) {
    throw new Error("Invalid decimal rate");
  }
}

function validateRateRow(row: RateRow, hasCacheWrite: boolean, requirePositive = false) {
  validateDecimalRate(row.input, requirePositive);
  validateDecimalRate(row.cachedInput);
  validateDecimalRate(row.output, requirePositive);
  if ((row.cacheWrite !== undefined) !== hasCacheWrite) {
    throw new Error("Inconsistent cache-write rate rule");
  }
  if (row.cacheWrite !== undefined) {
    validateDecimalRate(row.cacheWrite);
  }
}

export function parseRatePolicy(value: unknown): RatePolicy {
  if (!value || typeof value !== "object") throw new Error("Invalid rate policy");
  const p = structuredClone(value) as RatePolicy;
  validateDecimalRate(p.markup, true);
  validateDecimalRate(p.pointValueRmb, true);
  if (
    p.pointValueRmb !== "0.1"
    || !Number.isInteger(p.toolPoints)
    || p.toolPoints !== 1
    || !Array.isArray(p.models)
    || p.models.length < 2
    || p.models.length > 32
  ) {
    throw new Error("Existing point and tool entitlements must be preserved");
  }

  const seenRoutes = new Set<string>();
  const seenProviders = new Set<string>();
  for (const rate of p.models) {
    if (
      !rate
      || typeof rate.provider !== "string"
      || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(rate.provider)
      || typeof rate.model !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(rate.model)
      || !["RMB", "USD"].includes(rate.currency)
    ) {
      throw new Error("Unexpected or duplicate model");
    }
    const routeKey = `${rate.provider}/${rate.model}`;
    if (seenRoutes.has(routeKey)) throw new Error("Unexpected or duplicate model");
    seenRoutes.add(routeKey);
    seenProviders.add(rate.provider);

    validateDecimalRate(rate.exchangeRate, true);
    if (rate.peak === null) delete rate.peak;

    if (
      rate.offPeakDates !== undefined
      && (
        !Array.isArray(rate.offPeakDates)
        || rate.offPeakDates.length > 3660
        || rate.offPeakDates.some(
          day => typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day,
        )
        || new Set(rate.offPeakDates).size !== rate.offPeakDates.length
      )
    ) {
      throw new Error("Invalid off-peak calendar");
    }

    const hasCacheWrite = rate.cacheWrite !== undefined;
    validateRateRow(rate, hasCacheWrite);
    if (rate.peak) {
      validateRateRow(rate.peak, hasCacheWrite);
    }

    if (rate.longContext !== undefined) {
      const rule = rate.longContext;
      if (rule?.peak === null) delete rule.peak;
      if (
        !rule
        || !Number.isSafeInteger(rule.inputTokenThreshold)
        || rule.inputTokenThreshold < 1
        || rule.inputTokenThreshold > 10_000_000
        || Boolean(rate.peak) !== Boolean(rule.peak)
      ) {
        throw new Error("Invalid long-context rate rule");
      }
      validateRateRow(rule, hasCacheWrite);
      if (rule.peak) {
        validateRateRow(rule.peak, hasCacheWrite);
      }
    }
  }

  if (!seenProviders.has("riic-deepseek") || !seenProviders.has("riic-glm")) {
    throw new Error("Existing model rates must be preserved");
  }
  return structuredClone(p);
}

function peakTime(date: Date, offPeakDates: string[] = []) {
  const bj = new Date(date.getTime() + 8 * 3600_000);
  const day = bj.getUTCDay();
  const hour = bj.getUTCHours() + bj.getUTCMinutes() / 60;
  if (offPeakDates.includes(bj.toISOString().slice(0, 10))) return false;
  return day >= 1 && day <= 5 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
}

export function findModelRate(policy: RatePolicy, provider: string, model: string) {
  const rate = policy.models.find(row => row.provider === provider && row.model === model);
  if (!rate) throw new Error("Unknown actual model rate");
  return rate;
}

export function validateMeasuredUsage(usage: MeasuredUsage) {
  for (const value of [usage.inputTokens, usage.outputTokens, usage.cachedInputTokens]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
      throw new Error("Unmeasured token usage");
    }
  }
  if (usage.cachedInputTokens > usage.inputTokens) {
    throw new Error("Invalid cache usage");
  }
  if (
    usage.cacheWriteTokens !== undefined
    && (!Number.isSafeInteger(usage.cacheWriteTokens) || usage.cacheWriteTokens < 0 || usage.cacheWriteTokens > usage.inputTokens - usage.cachedInputTokens)
  ) {
    throw new Error("Invalid cache-write usage");
  }
  for (const [value, total] of [[usage.reasoningTokens, usage.outputTokens], [usage.imageTokens, usage.inputTokens]] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > total)) {
      throw new Error("Invalid token detail usage");
    }
  }
}

export function resolveModelPricingTier(rate: ModelRate, inputTokens: number): "base" | "long-context" {
  return rate.longContext && inputTokens > rate.longContext.inputTokenThreshold ? "long-context" : "base";
}

function modelRateTier(rate: ModelRate, inputTokens: number) {
  return resolveModelPricingTier(rate, inputTokens) === "long-context" ? rate.longContext! : rate;
}

export function priceModelCall(policy: RatePolicy, provider: string, model: string, usage: MeasuredUsage, at: Date) {
  const rate = findModelRate(policy, provider, model);
  validateMeasuredUsage(usage);
  const tier = modelRateTier(rate, usage.inputTokens);
  const row = tier.peak && peakTime(at, rate.offPeakDates) ? tier.peak : tier;
  const cacheWriteRate = row.cacheWrite;
  const cacheWriteTokens = cacheWriteRate !== undefined ? (usage.cacheWriteTokens ?? 0) : 0;
  const uncachedInputTokens = usage.inputTokens - usage.cachedInputTokens - cacheWriteTokens;
  const upstream = new Decimal(uncachedInputTokens).mul(row.input)
    .add(new Decimal(usage.cachedInputTokens).mul(row.cachedInput))
    .add(new Decimal(cacheWriteTokens).mul(cacheWriteRate ?? "0"))
    .add(new Decimal(usage.outputTokens).mul(row.output))
    .div(1_000_000)
    .mul(rate.exchangeRate);
  return {
    upstreamRmb: upstream.toFixed(12),
    chargedRmb: upstream.mul(policy.markup).toFixed(12),
    pricingTier: resolveModelPricingTier(rate, usage.inputTokens),
  };
}

export function tokenPoints(policy: RatePolicy, amounts: string[]) {
  return roundPoints(amounts.reduce((sum, amount) => sum.add(amount), new Decimal(0)).div(policy.pointValueRmb));
}

export function modelBudgetRoutes(budget: ModelCallBudget): ModelRoute[] {
  const routes = budget.routes ?? [{ provider: budget.provider, model: budget.model }];
  if (
    !Array.isArray(routes)
    || routes.length < 1
    || routes.length > 8
    || routes.some(route => !route || typeof route.provider !== "string" || typeof route.model !== "string")
    || new Set(routes.map(route => `${route.provider}/${route.model}`)).size !== routes.length
    || !routes.some(route => route.provider === budget.provider && route.model === budget.model)
  ) {
    throw new Error("Invalid model budget routes");
  }
  return routes;
}

export function budgetPoints(policy: RatePolicy, budget: ModelCallBudget): number;
export function budgetPoints(policy: RatePolicy, serializedBytes: number, maxOutputTokens: number): number;
export function budgetPoints(policy: RatePolicy, request: number | ModelCallBudget, legacyMaxOutputTokens?: number) {
  const legacy = typeof request === "number";
  if (legacy && (!Number.isSafeInteger(request) || request < 0 || request > 512_000)) {
    throw new Error("Model request exceeds budget limits");
  }
  const input = legacy ? request + 8192 : request.inputTokens;
  const maxOutputTokens = legacy ? legacyMaxOutputTokens : request.maxOutputTokens;
  if (
    !Number.isSafeInteger(input)
    || input < 0
    || (legacy && input > 520_192)
    || typeof maxOutputTokens !== "number"
    || !Number.isSafeInteger(maxOutputTokens)
    || maxOutputTokens < 1
    || maxOutputTokens > MAX_MODEL_CALL_OUTPUT_TOKENS
  ) {
    throw new Error("Model request exceeds budget limits");
  }
  const rates = legacy ? policy.models : modelBudgetRoutes(request).map(route => findModelRate(policy, route.provider, route.model));
  const worst = rates.map(rate => {
    const tiers = [
      { tier: rate, bound: Math.min(input, rate.longContext?.inputTokenThreshold ?? input) },
      ...(rate.longContext && input > rate.longContext.inputTokenThreshold ? [{ tier: rate.longContext, bound: input }] : []),
    ];
    return Decimal.max(...tiers.map(({ tier, bound }) => {
      const rows = [tier, ...(tier.peak ? [tier.peak] : [])];
      const inputRate = Decimal.max(...rows.flatMap(row => [row.input, row.cachedInput, ...(row.cacheWrite !== undefined ? [row.cacheWrite] : [])]));
      const outputRate = Decimal.max(...rows.map(row => row.output));
      return inputRate.mul(bound).add(outputRate.mul(maxOutputTokens)).div(1_000_000).mul(rate.exchangeRate).mul(policy.markup);
    }));
  });
  return Math.max(
    MIN_POINT_AMOUNT,
    Decimal.max(...worst).div(policy.pointValueRmb).toDecimalPlaces(POINT_DECIMAL_PLACES, Decimal.ROUND_CEIL).toNumber(),
  );
}

/** The worst-case cost is monotonic in output size for a fixed input and route set. */
export function fitModelCallBudget(policy: RatePolicy, request: ModelCallBudget, availablePoints: number) {
  const full = budgetPoints(policy, request);
  if (full <= availablePoints) return { maxOutputTokens: request.maxOutputTokens, points: full };
  let low = 1;
  let high = request.maxOutputTokens - 1;
  let best: { maxOutputTokens: number; points: number } | undefined;
  while (low <= high) {
    const maxOutputTokens = Math.floor((low + high) / 2);
    const points = budgetPoints(policy, { ...request, maxOutputTokens });
    if (points <= availablePoints) {
      best = { maxOutputTokens, points };
      low = maxOutputTokens + 1;
    } else high = maxOutputTokens - 1;
  }
  return best;
}
