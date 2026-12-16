import test from "node:test";
import assert from "node:assert/strict";

import { sumAgentCacheWriteTokens } from "./pricing.ts";
import { defaultRatePolicy, priceModelCall, tokenPoints } from "./rate-policy.ts";

const policy = defaultRatePolicy("1.2");
const at = new Date("2026-09-27T00:00:00.000Z");
const deepseek = ["riic-deepseek", "deepseek-v4.1-flash"] as const;
const glm = ["riic-glm", "glm-5.3-flash"] as const;
const usage = { inputTokens: 1000, cachedInputTokens: 100, outputTokens: 100 };

for (const [name, [provider, model], inputTokens, cachedInputTokens, outputTokens, upstream, charged, points] of [
  ["DeepSeek off-peak", deepseek, 1_000_000, 0, 1_000_000, 5, 6, 60],
  ["exclusive cached input", deepseek, 1_000_000, 250_000, 0, 0.755, 0.906, 9.06],
  ["GLM-5.3-Flash", glm, 1_000_000, 0, 1_000_000, 4.68, 5.616, 56.16],
  ["sub-cent conversation", deepseek, 1000, 100, 100, 0.001302, 0.0015624, 0.0156],
  ["zero usage", deepseek, 0, 0, 0, 0, 0, 0],
] as const) {
  test(`${name} uses published RMB rates and the configured multiplier`, () => {
    const cost = priceModelCall(policy, provider, model, { inputTokens, cachedInputTokens, outputTokens }, at);
    assert.equal(Number(cost.upstreamRmb), upstream);
    assert.equal(Number(cost.chargedRmb), charged);
    assert.equal(tokenPoints(policy, [cost.chargedRmb]), points);
  });
}

test("unknown provider or model is rejected without matching by name", () => {
  for (const [provider, model] of [["riic-deepseek", "unknown-model"], ["riic-deepseek", "other-deepseek-model"], ["riic-glm", "deepseek-v4.1-flash"]]) {
    assert.throws(() => priceModelCall(policy, provider, model, usage, at), /Unknown actual model rate/);
  }
});

test("missing and invalid usage cannot become a zero-token charge", () => {
  for (const fields of [{ inputTokens: undefined }, { outputTokens: undefined }, { inputTokens: -1 }, { inputTokens: 1.5 }, { cachedInputTokens: 1001 }]) {
    // @ts-expect-error An upstream response may omit a required token count.
    assert.throws(() => priceModelCall(policy, ...deepseek, { ...usage, ...fields }, at), /Unmeasured token usage|Invalid cache usage/);
  }
});

test("the published snapshot controls custom prices and FX", () => {
  const snapshot = defaultRatePolicy("1.75");
  snapshot.models[1] = { ...snapshot.models[1], currency: "USD", exchangeRate: "7.2", input: "0.3", cachedInput: "0.05", output: "0.9" };
  const cost = priceModelCall(snapshot, ...glm, { inputTokens: 1_000_000, cachedInputTokens: 250_000, outputTokens: 100_000 }, at);
  assert.equal(cost.upstreamRmb, "2.358000000000");
  assert.equal(cost.chargedRmb, "4.126500000000");
  assert.equal(tokenPoints(snapshot, [cost.chargedRmb]), 41.265);
});

test("cache writes use the published bucket while historical rates keep their formula", () => {
  const snapshot = defaultRatePolicy("1.2");
  const points = (cacheWriteTokens?: number) => {
    const cost = priceModelCall(snapshot, ...deepseek, { ...usage, cacheWriteTokens }, at);
    return tokenPoints(snapshot, [cost.chargedRmb]);
  };
  assert.equal(points(200), 0.0156);
  const rate = snapshot.models[0];
  rate.cacheWrite = "3";
  rate.peak!.cacheWrite = "6";
  assert.equal(points(200), 0.0204);
  assert.equal(points(0), 0.0156);
  assert.throws(() => points(), /Unmeasured cache-write usage/);
  for (const count of [-1, 0.5, 901, Number.NaN]) assert.throws(() => points(count), /Invalid cache-write usage/);
});

test("cache-write totals require every model step and distinguish zero, missing and invalid counters", () => {
  const step = (cacheWriteTokens?: number) => ({ inputTokens: 100, inputTokenDetails: { cacheReadTokens: 20, cacheWriteTokens } });
  assert.equal(sumAgentCacheWriteTokens([step(0), step(0)]), 0);
  assert.equal(sumAgentCacheWriteTokens([step(10), step(20)]), 30);
  assert.equal(sumAgentCacheWriteTokens([step(10), step()]), undefined);
  assert.equal(sumAgentCacheWriteTokens([]), undefined);
  for (const count of [-1, 0.5, 81, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => sumAgentCacheWriteTokens([step(count)]), /Invalid cache-write usage/);
  }
  assert.throws(() => sumAgentCacheWriteTokens([step(-1), step(1)]), /Invalid cache-write usage/);
});

test("direct adapters preserve raw missing counters instead of accepting synthesized SDK zero", () => {
  const step = { inputTokens: 100, inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 } };
  assert.equal(sumAgentCacheWriteTokens([{ ...step, raw: { input_tokens: 100, output_tokens: 10 } }]), undefined);
  assert.equal(sumAgentCacheWriteTokens([{ ...step, raw: { input_tokens: 100, cache_creation_input_tokens: 0 } }]), 0);
  assert.equal(sumAgentCacheWriteTokens([{ ...step, inputTokenDetails: { cacheWriteTokens: 20 }, raw: { input_tokens: 80, cache_creation_input_tokens: 20 } }]), 20);
  const compatible = { inputTokens: 100, inputTokenDetails: { cacheReadTokens: 0 } };
  assert.equal(sumAgentCacheWriteTokens([{ ...compatible, raw: { prompt_tokens: 100, prompt_tokens_details: { cache_write_tokens: 20 } } }]), 20);
  assert.equal(sumAgentCacheWriteTokens([{ ...compatible, raw: { prompt_tokens: 100 } }]), undefined);
  assert.throws(() => sumAgentCacheWriteTokens([{ ...step, raw: { cache_creation_input_tokens: 20 } }]), /Invalid cache-write usage/);
  assert.throws(() => sumAgentCacheWriteTokens([{ ...compatible, raw: { prompt_tokens_details: { cache_write_tokens: -1 } } }]), /Invalid cache-write usage/);
});
