import assert from "node:assert/strict";
import test from "node:test";
import {
  budgetPoints,
  createRatePolicyDraft,
  defaultRatePolicy,
  modelBudgetRoutes,
  parseRatePolicy,
  priceModelCall,
  supplementalModelRate,
  tokenPoints,
  type LongContextRate,
  type ModelRate,
} from "./rate-policy.ts";

const gptRate: ModelRate = {
  provider: "riic-gpt",
  model: "gpt-6.1-sol",
  currency: "USD",
  exchangeRate: "7",
  input: "5",
  cachedInput: "1",
  output: "15",
};

test("rate drafts require an explicitly published multiplier", () => {
  const draft = createRatePolicyDraft();
  assert.equal(draft.markup, "");
  assert.ok(draft.models.every(rate => !rate.offPeakDates?.length));
  assert.throws(() => parseRatePolicy(draft));
  for (const markup of ["", "0", "-1", "NaN"]) assert.throws(() => defaultRatePolicy(markup));
  assert.equal(defaultRatePolicy("1.35").markup, "1.35");
  assert.equal(draft.markup, "");
});

test("model rates preserve cache partition, precision, FX and peak boundaries", () => {
  const policy = defaultRatePolicy("1.2");
  const usage = { inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 100_000 };
  const peak = priceModelCall(policy, "riic-deepseek", "deepseek-v4.1-flash", usage, new Date("2026-10-12T01:00:00Z"));
  assert.equal(peak.upstreamRmb, "2.016000000000");
  assert.equal(peak.chargedRmb, "2.419200000000");
  assert.equal(peak.pricingTier, "base");

  const offPeak = priceModelCall(policy, "riic-deepseek", "deepseek-v4.1-flash", usage, new Date("2026-10-12T04:00:00Z"));
  assert.equal(offPeak.upstreamRmb, "1.008000000000");
  assert.equal(tokenPoints(policy, ["0.01", "0.01"]), 0.2);
  assert.equal(tokenPoints(policy, []), 0);
  assert.throws(() => priceModelCall(policy, "unknown", "unknown", usage, new Date()));
  assert.throws(() => priceModelCall(policy, "riic-glm", "glm-5.3-flash", { ...usage, cachedInputTokens: 2_000_000 }, new Date()));
  assert.throws(() => parseRatePolicy({ ...policy, pointValueRmb: "1" }));

  const fx = structuredClone(policy);
  fx.models[1].currency = "USD";
  fx.models[1].exchangeRate = "7";
  assert.equal(priceModelCall(fx, "riic-glm", "glm-5.3-flash", { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 }, new Date()).upstreamRmb, "7.560000000000");
  assert.ok(budgetPoints(policy, 20_000, 2048) > 0);
  assert.throws(() => budgetPoints(policy, 512_001, 2048));
});

test("supplemental model uses its own identity and off-peak calendar overrides", () => {
  const policy = parseRatePolicy(defaultRatePolicy("1.2"));
  const rate = supplementalModelRate();
  const usage = { inputTokens: 1_000_000, cachedInputTokens: 250_000, outputTokens: 100_000 };
  const cost = (at: string) => priceModelCall(policy, rate.provider, rate.model, usage, new Date(at));
  assert.equal(cost("2026-11-16T01:00:00Z").upstreamRmb, "2.310000000000");
  assert.equal(cost("2026-11-16T04:00:00Z").upstreamRmb, "1.155000000000");
  policy.models[2].offPeakDates = ["2027-02-05"];
  assert.equal(cost("2027-02-05T01:00:00Z").upstreamRmb, "1.155000000000");
  assert.equal(cost("2027-02-08T01:00:00Z").upstreamRmb, "2.310000000000");
});

test("extensible multi-model rate catalog supports arbitrary providers and configurable long-context thresholds", () => {
  const base = defaultRatePolicy("1.2");
  const customLongContext: LongContextRate = { inputTokenThreshold: 128_000, input: "10", cachedInput: "2", output: "22.5" };
  const extraProvider: ModelRate = {
    provider: "riic-claude",
    model: "claude-sonnet-4",
    currency: "USD",
    exchangeRate: "7.2",
    input: "3",
    cachedInput: "0.3",
    cacheWrite: "3.75",
    output: "15",
    longContext: { inputTokenThreshold: 200_000, input: "6", cachedInput: "0.6", cacheWrite: "7.5", output: "22.5" },
  };
  const policy = parseRatePolicy({
    ...base,
    models: [...base.models, { ...gptRate, longContext: customLongContext }, extraProvider],
  });
  assert.equal(policy.models.length, 5);

  // At threshold -> base tier; above threshold -> long-context tier
  const atThreshold = priceModelCall(policy, "riic-gpt", "gpt-6.1-sol", { inputTokens: 128_000, cachedInputTokens: 0, outputTokens: 1000 }, new Date("2026-10-12T04:00:00Z"));
  assert.equal(atThreshold.pricingTier, "base");
  const aboveThreshold = priceModelCall(policy, "riic-gpt", "gpt-6.1-sol", { inputTokens: 128_001, cachedInputTokens: 0, outputTokens: 1000 }, new Date("2026-10-12T04:00:00Z"));
  assert.equal(aboveThreshold.pricingTier, "long-context");
  assert.ok(Number(aboveThreshold.upstreamRmb) > Number(atThreshold.upstreamRmb));

  // Optional cacheWrite + longContext on extensible provider
  const claudeAbove = priceModelCall(policy, "riic-claude", "claude-sonnet-4", { inputTokens: 250_000, cachedInputTokens: 50_000, cacheWriteTokens: 50_000, outputTokens: 2000 }, new Date("2026-10-12T04:00:00Z"));
  assert.equal(claudeAbove.pricingTier, "long-context");

  // Rejects duplicate provider/model routes or missing core providers
  assert.throws(() => parseRatePolicy({ ...policy, models: [...policy.models, extraProvider] }));
  assert.throws(() => parseRatePolicy({ ...base, models: [base.models[0], base.models[2]] }));
});

test("budgetPoints reserves worst-case across candidate routes, tiers, and configurable maxOutputTokens", () => {
  const base = defaultRatePolicy("1.2");
  const policy = parseRatePolicy({
    ...base,
    models: [...base.models, { ...gptRate, longContext: { inputTokenThreshold: 200_000, input: "10", cachedInput: "2", output: "22.5" } }],
  });
  const routes = modelBudgetRoutes({
    provider: "riic-deepseek",
    model: "deepseek-v4.1-flash",
    inputTokens: 10_000,
    maxOutputTokens: 16_384,
    routes: [
      { provider: "riic-deepseek", model: "deepseek-v4.1-flash" },
      { provider: "riic-glm", model: "glm-5.3-flash" },
    ],
  });
  assert.equal(routes.length, 2);

  const singleRoutePts = budgetPoints(policy, { provider: "riic-glm", model: "glm-5.3-flash", inputTokens: 10_000, maxOutputTokens: 16_384 });
  const multiRoutePts = budgetPoints(policy, {
    provider: "riic-deepseek",
    model: "deepseek-v4.1-flash",
    inputTokens: 10_000,
    maxOutputTokens: 16_384,
    routes,
  });
  assert.ok(multiRoutePts >= singleRoutePts);

  const shortGpt = budgetPoints(policy, { provider: "riic-gpt", model: "gpt-6.1-sol", inputTokens: 100_000, maxOutputTokens: 16_384 });
  const longGpt = budgetPoints(policy, { provider: "riic-gpt", model: "gpt-6.1-sol", inputTokens: 250_000, maxOutputTokens: 16_384 });
  assert.ok(longGpt > shortGpt);
});
