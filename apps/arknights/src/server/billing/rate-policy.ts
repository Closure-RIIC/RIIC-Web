import { Decimal } from "decimal.js";
import { POINT_DECIMAL_PLACES, MIN_POINT_AMOUNT } from "../../billing-points.ts";
import { POINT_VALUE_RMB, SOLVE_TOOL_POINTS } from "./config.ts";
import { roundPoints } from "./points.ts";

export const AGENT_MAX_OUTPUT_TOKENS = 20_480;
export const AGENT_MAX_MODEL_STEPS = 12;
export const MAX_MODEL_TEXT_BYTES = 512_000;
export const IMAGE_ATTACHMENT_TOKEN_BUDGET = 8_192;
const PG_INT4_MAX = 2_147_483_647;
const MAX_MODEL_INPUT_TOKENS = 1_048_576;

export type ModelRate = {
  provider: string; model: string; currency: "RMB" | "USD"; exchangeRate: string;
  input: string; cachedInput: string; output: string;
  peak?: { input: string; cachedInput: string; output: string };
  offPeakDates?: string[];
};
export type RatePolicy = { markup: string; pointValueRmb: string; toolPoints: number; models: ModelRate[] };
export type MeasuredUsage = { inputTokens: number; outputTokens: number; cachedInputTokens: number };
export type ModelCallBudget = { inputTokens: number; maxOutputTokens: number };

export const OFFICIAL_DEEPSEEK_PROVIDER = "riic-deepseek-official";
export const OFFICIAL_DEEPSEEK_MODEL = "deepseek-flash";

// DeepSeek's RMB list price, checked 2026-11-16:
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing
// Holiday schedules (weekends remain off-peak even on a make-up workday):
// https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm
// https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm
export function officialDeepSeekRate(): ModelRate {
  return {
    provider: OFFICIAL_DEEPSEEK_PROVIDER, model: OFFICIAL_DEEPSEEK_MODEL,
    currency: "RMB", exchangeRate: "1", input: "1", cachedInput: "0.02", output: "4",
    peak: { input: "2", cachedInput: "0.04", output: "8" },
    offPeakDates: [
      "2026-01-01", "2026-01-02", "2026-01-03",
      "2026-02-15", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-02-21", "2026-02-22", "2026-02-23",
      "2026-04-04", "2026-04-05", "2026-04-06",
      "2026-05-01", "2026-05-02", "2026-05-03", "2026-05-04", "2026-05-05",
      "2026-06-19", "2026-06-20", "2026-06-21", "2026-09-25", "2026-09-26", "2026-09-27",
      "2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07",
      "2027-01-01", "2027-01-02", "2027-01-03",
      "2027-02-05", "2027-02-06", "2027-02-07", "2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11", "2027-02-12", "2027-02-13",
      "2027-04-03", "2027-04-04", "2027-04-05",
      "2027-05-01", "2027-05-02", "2027-05-03", "2027-05-04", "2027-05-05",
      "2027-06-09", "2027-09-15",
      "2027-10-01", "2027-10-02", "2027-10-03", "2027-10-04", "2027-10-05", "2027-10-06", "2027-10-07",
    ],
  };
}

export function defaultRatePolicy(): RatePolicy {
  return { markup: "1.2", pointValueRmb: String(POINT_VALUE_RMB), toolPoints: SOLVE_TOOL_POINTS, models: [
    { provider: "riic-deepseek", model: "deepseek-v4.1-flash", currency: "RMB", exchangeRate: "1", input: "1", cachedInput: "0.02", output: "4", peak: { input: "2", cachedInput: "0.04", output: "8" } },
    { provider: "riic-glm", model: "glm-5.3-flash", currency: "RMB", exchangeRate: "1", input: process.env.AGENT_GLM_INPUT_RMB_PER_MILLION ?? "1.08", cachedInput: process.env.AGENT_GLM_CACHED_INPUT_RMB_PER_MILLION ?? "0.216", output: process.env.AGENT_GLM_OUTPUT_RMB_PER_MILLION ?? "3.6" },
    officialDeepSeekRate(),
  ] };
}
function price(value: unknown, positive = false) {
  if (typeof value !== "string" || !/^\d{1,7}(\.\d{1,8})?$/.test(value) || (positive && new Decimal(value).lte(0))) throw new Error("Invalid decimal rate");
}
export function parseRatePolicy(value: unknown): RatePolicy {
  if (!value || typeof value !== "object") throw new Error("Invalid rate policy");
  const p = value as RatePolicy;
  price(p.markup, true); price(p.pointValueRmb, true);
  if (p.pointValueRmb !== "0.1" || !Number.isInteger(p.toolPoints) || p.toolPoints !== 1 || !Array.isArray(p.models) || ![2, 3].includes(p.models.length)) throw new Error("Existing point and tool entitlements must be preserved");
  const expected = new Set(["riic-deepseek/deepseek-v4.1-flash", "riic-glm/glm-5.3-flash"]);
  if (p.models.length === 3) expected.add(`${OFFICIAL_DEEPSEEK_PROVIDER}/${OFFICIAL_DEEPSEEK_MODEL}`);
  for (const rate of p.models) {
    if (!expected.delete(`${rate.provider}/${rate.model}`) || !["RMB", "USD"].includes(rate.currency)) throw new Error("Unexpected or duplicate model");
    price(rate.exchangeRate, true);
    for (const row of [rate, ...(rate.peak ? [rate.peak] : [])]) { price(row.input); price(row.cachedInput); price(row.output); }
    if (rate.offPeakDates !== undefined && (!Array.isArray(rate.offPeakDates) || rate.offPeakDates.length > 3660 ||
      rate.offPeakDates.some(day => typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) ||
      new Set(rate.offPeakDates).size !== rate.offPeakDates.length)) throw new Error("Invalid off-peak calendar");
  }
  return structuredClone(p);
}
function peakTime(date: Date, offPeakDates: string[] = []) {
  const bj = new Date(date.getTime() + 8 * 3600_000); const d = bj.getUTCDay(); const h = bj.getUTCHours();
  return !offPeakDates.includes(bj.toISOString().slice(0, 10)) && d >= 1 && d <= 5 && ((h >= 9 && h < 12) || (h >= 14 && h < 18));
}
export function findModelRate(policy: RatePolicy, provider: string, model: string) {
  const rate = policy.models.find(row => row.provider === provider && row.model === model);
  if (!rate) throw new Error("Unknown actual model rate");
  return rate;
}
export function validateMeasuredUsage(usage: MeasuredUsage) {
  for (const value of [usage.inputTokens, usage.outputTokens, usage.cachedInputTokens]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > PG_INT4_MAX) throw new Error("Unmeasured token usage");
  }
  if (usage.cachedInputTokens > usage.inputTokens) throw new Error("Invalid cache usage");
}
export function priceModelCall(policy: RatePolicy, provider: string, model: string, usage: MeasuredUsage, at: Date) {
  const rate = findModelRate(policy, provider, model);
  validateMeasuredUsage(usage);
  const row = rate.peak && peakTime(at, rate.offPeakDates) ? rate.peak : rate;
  const upstream = new Decimal(usage.inputTokens - usage.cachedInputTokens).mul(row.input)
    .add(new Decimal(usage.cachedInputTokens).mul(row.cachedInput)).add(new Decimal(usage.outputTokens).mul(row.output))
    .div(1_000_000).mul(rate.exchangeRate);
  return { upstreamRmb: upstream.toFixed(12), chargedRmb: upstream.mul(policy.markup).toFixed(12) };
}
export function tokenPoints(policy: RatePolicy, amounts: string[]) {
  return roundPoints(amounts.reduce((sum, amount) => sum.add(amount), new Decimal(0)).div(policy.pointValueRmb));
}

/**
 * Compute input & output token bounds for a model call without charging base64 image bytes as text.
 * Only real `part.type === "file"` entries in `params.prompt` are redacted; tool outputs remain untouched.
 */
export function estimateModelCallBudget(params: {
  prompt?: readonly unknown[];
  tools?: unknown;
  maxOutputTokens?: number;
}): ModelCallBudget {
  let imageCount = 0;
  const redactedPrompt = Array.isArray(params.prompt)
    ? params.prompt.map(message => {
        if (!message || typeof message !== "object" || !("content" in message) || !Array.isArray(message.content)) {
          return message;
        }
        return {
          ...message,
          content: message.content.map((part: unknown) => {
            if (!part || typeof part !== "object" || !("type" in part) || part.type !== "file") return part;
            const mediaType = "mediaType" in part && typeof part.mediaType === "string" ? part.mediaType : "";
            if (mediaType.startsWith("image/")) imageCount++;
            return { ...part, data: "reserved-separately" };
          }),
        };
      })
    : params.prompt;
  const textBytes = Buffer.byteLength(JSON.stringify({ prompt: redactedPrompt, tools: params.tools }));
  if (textBytes > MAX_MODEL_TEXT_BYTES) throw new Error("Model request exceeds budget limits");
  const maxOutputTokens = params.maxOutputTokens ?? AGENT_MAX_OUTPUT_TOKENS;
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > AGENT_MAX_OUTPUT_TOKENS) {
    throw new Error("Model request exceeds budget limits");
  }
  return {
    inputTokens: textBytes + 8_192 + imageCount * IMAGE_ATTACHMENT_TOKEN_BUDGET,
    maxOutputTokens,
  };
}

export function budgetPoints(policy: RatePolicy, budget: ModelCallBudget): number;
export function budgetPoints(policy: RatePolicy, serializedBytes: number, maxOutputTokens: number): number;
export function budgetPoints(policy: RatePolicy, request: number | ModelCallBudget, legacyMaxOutputTokens?: number) {
  const legacy = typeof request === "number";
  if (legacy && (!Number.isSafeInteger(request) || request < 0 || request > MAX_MODEL_TEXT_BYTES)) {
    throw new Error("Model request exceeds budget limits");
  }
  const input = legacy ? request + 8_192 : request.inputTokens;
  const maxOutputTokens = legacy ? legacyMaxOutputTokens : request.maxOutputTokens;
  if (!Number.isSafeInteger(input) || input < 0 || input > MAX_MODEL_INPUT_TOKENS
    || typeof maxOutputTokens !== "number" || !Number.isSafeInteger(maxOutputTokens)
    || maxOutputTokens < 1 || maxOutputTokens > AGENT_MAX_OUTPUT_TOKENS) {
    throw new Error("Model request exceeds budget limits");
  }
  const worst = policy.models.map(rate => {
    const rows = [rate, ...(rate.peak ? [rate.peak] : [])];
    const inputRate = Decimal.max(...rows.flatMap(row => [row.input, row.cachedInput]));
    const outputRate = Decimal.max(...rows.map(row => row.output));
    return inputRate.mul(input).add(outputRate.mul(maxOutputTokens)).div(1_000_000).mul(rate.exchangeRate).mul(policy.markup);
  });
  return Math.max(MIN_POINT_AMOUNT, Decimal.max(...worst).div(policy.pointValueRmb).toDecimalPlaces(POINT_DECIMAL_PLACES, Decimal.ROUND_CEIL).toNumber());
}

/** Fit the whole call, including its current input, within the remaining continuation reservation. */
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
    } else {
      high = maxOutputTokens - 1;
    }
  }
  return best;
}
