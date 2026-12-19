import assert from "node:assert/strict";
import test from "node:test";
import type { LanguageModelV4, LanguageModelV4StreamPart, LanguageModelV4Usage } from "@ai-sdk/provider";
import { createGuardedAgentModel, type GuardedAgentModelPorts } from "./guarded-model.ts";
import { compileFilterPolicy } from "../safety/filter-policy.ts";
import { defaultRatePolicy, priceModelCall, tokenPoints, type RatePolicy } from "../billing-guard/rate-policy.ts";

const at = new Date("2026-11-22T00:00:00Z");
const usage = (write?: number): LanguageModelV4Usage => ({
  inputTokens: { total: 1000, noCache: undefined, cacheRead: 100, cacheWrite: write },
  outputTokens: { total: 100, text: undefined, reasoning: undefined },
});
const finish = (measured = usage()): LanguageModelV4StreamPart => ({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: measured });
const answer = (model: string, measured = usage()): LanguageModelV4StreamPart[] => [
  { type: "response-metadata", modelId: model },
  { type: "text-start", id: "text" },
  { type: "text-delta", id: "text", delta: "A verified answer." },
  { type: "text-end", id: "text" },
  finish(measured),
];
const options = { prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }] };

function fixture(provider = "deepseek", modelId = "deepseek-v4.1-flash") {
  let policy = defaultRatePolicy("1.5");
  for (const row of policy.models) delete row.peak;
  let parts = answer(modelId);
  let upstreamCalls = 0;
  let generated = 0;
  let reservationError = false;
  let upstreamError = false;
  let override: number | undefined;
  let receivedLimit: number | undefined;
  const sequence: string[] = [];
  const reservations: Array<{ policy: RatePolicy; budget: Parameters<GuardedAgentModelPorts["beginModelCall"]>[2]; continuation: boolean }> = [];
  const calls: Parameters<GuardedAgentModelPorts["finishModelCall"]>[0][] = [];
  const prices: Array<number | undefined> = [];
  const filters: Parameters<GuardedAgentModelPorts["recordFilterEvent"]>[0][] = [];
  const settlements: string[] = [];
  let deliveries = 0;
  const upstream: LanguageModelV4 = {
    specificationVersion: "v4", provider: "test", modelId, supportedUrls: {},
    async doGenerate() { generated++; throw new Error("Unexpected unguarded generate"); },
    async doStream(params) {
      upstreamCalls++; sequence.push("provider"); receivedLimit = params.maxOutputTokens;
      if (upstreamError) throw new Error("Provider unavailable");
      return { stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) { for (const part of parts) controller.enqueue(part); controller.close(); },
      }) };
    },
  };
  const ports: GuardedAgentModelPorts = {
    async beginModelCall(_run, step, budget, { continuation }) {
      sequence.push("reserve");
      if (reservationError) throw new Error("Insufficient budget");
      reservations.push({ policy: structuredClone(policy), budget, continuation });
      return { id: String(step), policy: reservations.at(-1)!.policy, outputTokenOverride: override };
    },
    async finishModelCall(input) {
      calls.push(input);
      let points: number | undefined;
      try {
        if (input.usage && input.provider && input.model) {
          const frozen = reservations[Number(input.id)].policy;
          points = tokenPoints(frozen, [priceModelCall(frozen, input.provider, input.model, input.usage, at).chargedRmb]);
        }
      } catch { /* Unknown upstream usage must remain unpriced. */ }
      prices.push(points);
    },
    async markRunDelivered() { deliveries++; },
    async settleAgentRun(_run, state) { settlements.push(state); },
    async recordFilterEvent(event) { filters.push(event); },
    async recordGatewayRoute() { throw new Error("Direct models must not query gateway traces"); },
  };
  const selection = { id: provider, label: provider, provider: "riic-" + provider, model: modelId,
    vision: false, maxImages: 0, imageTokensPerImage: 0,
    routes: [{ provider: "unrelated-provider", model: "wrong-budget-model" }] };
  const run = createGuardedAgentModel({
    runId: "run", sessionId: "session", requestId: "request", userId: "user", filterVersion: "filter",
    selection, identity: "direct", model: upstream,
    filter: compileFilterPolicy({ rules: [{ id: "blocked", text: "BLOCKED_WORD", kind: "word", enabled: true }], allow: [] }),
  }, ports);
  return { run, sequence, reservations, calls, prices, filters, settlements, selection,
    setParts(value: LanguageModelV4StreamPart[]) { parts = value; },
    setPolicy(value: RatePolicy) { policy = value; },
    setReservationError() { reservationError = true; },
    setUpstreamError() { upstreamError = true; },
    setOverride(value: number) { override = value; },
    get policy() { return policy; }, get upstreamCalls() { return upstreamCalls; }, get generated() { return generated; },
    get deliveries() { return deliveries; }, get receivedLimit() { return receivedLimit; },
  };
}

async function consume(run: ReturnType<typeof createGuardedAgentModel>) {
  const response = await run.model.doStream(options);
  const received: LanguageModelV4StreamPart[] = [];
  const reader = response.stream.getReader();
  while (true) { const item = await reader.read(); if (item.done) return received; received.push(item.value); }
}

test("direct guarded models reserve the configured route and freeze each admitted rate snapshot", async () => {
  const f = fixture();
  const response = await f.run.model.doStream(options);
  assert.deepEqual(f.sequence, ["reserve", "provider"]);
  assert.deepEqual(f.reservations[0].budget.routes, [{ provider: "riic-deepseek", model: "deepseek-v4.1-flash" }]);
  f.setPolicy({ ...f.policy, markup: "2" });
  await response.stream.pipeTo(new WritableStream());
  assert.equal(f.prices[0], 0.0195);
  await consume(f.run);
  assert.equal(f.prices[1], 0.026);
  assert.equal(f.calls.length, 2);
  await Promise.all([f.run.deliver(), f.run.deliver()]);
  await Promise.all([f.run.finalize("completed"), f.run.finalize("failed")]);
  assert.equal(f.deliveries, 1);
  assert.deepEqual(f.settlements, ["completed"]);
  await assert.rejects(consume(f.run), /already closing/);
  await assert.rejects(async () => f.run.model.doGenerate(options), /require streaming/);
  assert.equal(f.generated, 0);
});

test("direct model identity is mandatory before content or tools and cannot change within a call", async t => {
  for (const [name, parts] of [
    ["unexpected model", answer("unexpected-model")],
    ["missing model", answer("deepseek-v4.1-flash").slice(1)],
    ["missing metadata model", [{ type: "response-metadata" }, ...answer("deepseek-v4.1-flash").slice(1)]],
    ["changed model", [answer("deepseek-v4.1-flash")[0], { type: "response-metadata", modelId: "glm-5.3-flash" }, ...answer("deepseek-v4.1-flash").slice(1)]],
    ["tool before identity", [{ type: "tool-call", toolCallId: "tool", toolName: "solve_schedule", input: "{}" }]],
  ] as Array<[string, LanguageModelV4StreamPart[]]>) {
    await t.test(name, async () => {
      const f = fixture(); f.setParts(parts);
      await assert.rejects(consume(f.run), /本次回复中断/);
      assert.equal(f.calls.length, 1);
      assert.equal(f.calls[0].error, "identity_failed");
      assert.equal(f.calls[0].provider, undefined);
      assert.equal(f.calls[0].usage, undefined);
      assert.equal(f.prices[0], undefined);
    });
  }
});

test("both direct providers retain explicit cache writes and keep missing or malformed usage unpriced", async t => {
  for (const [provider, model] of [["deepseek", "deepseek-v4.1-flash"], ["glm", "glm-5.3-flash"]]) {
    for (const write of [undefined, 0, 200, -1]) {
      await t.test(provider + " cache writes " + write, async () => {
        const f = fixture(provider, model);
        for (const rate of f.policy.models) rate.cacheWrite = "3";
        f.setParts(answer(model, usage(write)));
        await consume(f.run);
        assert.equal(f.calls.length, 1);
        if (write === undefined || write < 0) assert.equal(f.prices[0], undefined);
        else {
          assert.equal(f.calls[0].usage?.cacheWriteTokens, write);
          const measured = { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 100, cacheWriteTokens: write };
          assert.equal(f.prices[0], tokenPoints(f.policy, [priceModelCall(f.policy, "riic-" + provider, model, measured, at).chargedRmb]));
        }
        if (write === -1) { assert.equal(f.calls[0].usage, undefined); assert.equal(f.calls[0].error, "invalid_cache_write_usage"); }
      });
    }
  }
  for (const measured of [
    { ...usage(), inputTokens: { ...usage().inputTokens, total: undefined } },
    { ...usage(), outputTokens: { ...usage().outputTokens, total: undefined } },
    { ...usage(1), inputTokens: { total: 2, noCache: undefined, cacheRead: 2, cacheWrite: 1 } },
    { ...usage(), inputTokens: { ...usage().inputTokens, total: -1 } },
  ]) {
    const f = fixture(); f.setParts(answer("deepseek-v4.1-flash", measured));
    await consume(f.run);
    assert.equal(f.prices[0], undefined);
  }
  const synthesized = fixture();
  for (const rate of synthesized.policy.models) rate.cacheWrite = "3";
  synthesized.setParts(answer("deepseek-v4.1-flash", { ...usage(0), raw: { input_tokens: 1000, output_tokens: 100 } }));
  await consume(synthesized.run);
  assert.equal(synthesized.calls[0].usage?.cacheWriteTokens, undefined);
  assert.equal(synthesized.prices[0], undefined);
  const partial = fixture();
  for (const rate of partial.policy.models) rate.cacheWrite = "3";
  partial.setParts(answer("deepseek-v4.1-flash", usage(10)));
  await consume(partial.run);
  partial.setParts(answer("deepseek-v4.1-flash", usage()));
  await consume(partial.run);
  assert.notEqual(partial.prices[0], undefined);
  assert.equal(partial.prices[1], undefined, "one measured step cannot confirm another step's missing cache usage");
});

test("model steps retain exclusive cache buckets and settle once regardless of tool count", async () => {
  const f = fixture();
  for (const rate of f.policy.models) rate.cacheWrite = "3";
  const measured = { inputTokens: { total: 2, noCache: 0, cacheRead: 1, cacheWrite: 1 }, outputTokens: { total: 10, text: 10, reasoning: undefined } };
  f.setParts([
    { type: "response-metadata", modelId: "deepseek-v4.1-flash" },
    ...["tool-a", "tool-b"].map(toolCallId => ({ type: "tool-call" as const, toolCallId, toolName: "calculate_mastery", input: "{}" })),
    finish(measured),
  ]);
  await consume(f.run);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].usage, { inputTokens: 2, outputTokens: 10, cachedInputTokens: 1, cacheWriteTokens: 1 });
  const expected = priceModelCall(f.policy, "riic-deepseek", "deepseek-v4.1-flash", f.calls[0].usage!, at);
  assert.equal(f.prices[0], tokenPoints(f.policy, [expected.chargedRmb]));
});

test("direct guard blocks tool arguments, masks output and records the corresponding filter stages", async () => {
  const f = fixture();
  f.setParts([
    { type: "response-metadata", modelId: "deepseek-v4.1-flash" },
    { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta: "BLOCKED_" },
    { type: "text-delta", id: "text", delta: "WORD" },
    { type: "text-end", id: "text" }, finish(),
  ]);
  const parts = await consume(f.run);
  assert.equal(parts.filter(p => p.type === "text-delta").map(p => p.delta).join(""), "***");
  assert.deepEqual(f.filters.map(e => e.stage), ["output"]);
  f.setParts([
    { type: "response-metadata", modelId: "deepseek-v4.1-flash" },
    { type: "tool-input-start", id: "tool", toolName: "solve_schedule" },
    { type: "tool-input-delta", id: "tool", delta: '{"value":"BLOCKED_WORD"}' },
    { type: "tool-input-end", id: "tool" },
    { type: "tool-call", toolCallId: "tool", toolName: "solve_schedule", input: '{"value":"BLOCKED_WORD"}' },
    finish(),
  ]);
  await assert.rejects(consume(f.run), /本次回复中断/);
  assert.deepEqual(f.filters.map(e => e.stage), ["output", "tool_input"]);
  assert.equal(f.calls.at(-1)!.usage, undefined);
});

test("reservation and setup failures stop execution and close every active call", async () => {
  const refused = fixture(); refused.setReservationError();
  await assert.rejects(consume(refused.run), /Insufficient budget/);
  assert.equal(refused.upstreamCalls, 0);
  assert.equal(refused.calls.length, 0);
  await refused.run.finalize("failed");
  const failed = fixture(); failed.setUpstreamError();
  await assert.rejects(consume(failed.run), /Provider unavailable/);
  assert.equal(failed.calls.length, 1);
  assert.equal(failed.calls[0].error, "setup_failed");
  await failed.run.finalize("failed");
});

test("continuation reuses the guarded route and applies the reserved output cap", async () => {
  const f = fixture();
  await consume(f.run);
  f.run.enterContinuation(); f.setOverride(32);
  await consume(f.run);
  assert.deepEqual(f.reservations.map(r => r.continuation), [false, true]);
  assert.equal(f.receivedLimit, 32);
  assert.equal(f.calls.length, 2);
});

test("cancellation after measured finish cannot record the same model call again", async () => {
  const f = fixture();
  const response = await f.run.model.doStream(options);
  const reader = response.stream.getReader();
  while (true) {
    const item = await reader.read();
    assert.equal(item.done, false);
    if (item.value?.type === "finish") break;
  }
  await reader.cancel("client closed after finish");
  await f.run.finalize("cancelled");
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].usage);
  assert.deepEqual(f.settlements, ["cancelled"]);
});
