import { test } from "node:test";
import assert from "node:assert/strict";
import { stepCountIs, streamText, tool } from "ai";
import { z } from "zod";
import { createGuardedAgentModel } from "../src/billing-guard/guarded-model.ts";
import { createNoopBillingHooks, type AgentBillingHooks, type ModelCallSettlement } from "../src/billing-guard/route-billing.ts";
import { normalizeModelUsage, GatewayUsageError } from "../src/gateway/gateway-usage.ts";
import { estimateModelCall, ModelCapabilityError } from "../src/gateway/call-estimate.ts";
import { AgentModelUnavailableError, ModelRegistry } from "../src/gateway/model-registry.ts";
import { assertLoopbackGateway } from "../src/gateway/route-verification.ts";
import { collect, DEEPSEEK_MEMBER, deepseek, filter, GLM_MEMBER, registry, scriptedModel, textTurn, toolTurn, usage, visibleText } from "./helpers.ts";

function guarded(turns: Parameters<typeof scriptedModel>[0], billing: AgentBillingHooks = createNoopBillingHooks()) {
  const script = scriptedModel(turns);
  const events: unknown[] = [];
  let delivered = 0;
  const g = createGuardedAgentModel({
    model: script.model, selection: deepseek, billing, registry,
    filter: { filter, record: event => { events.push(event); } },
    onDelivered: () => { delivered++; },
  });
  return { ...g, script, events, delivered: () => delivered };
}

test("route mismatch fails closed: no text reaches the UI stream and the call settles as identity_failed", async () => {
  const billing = createNoopBillingHooks();
  const g = guarded([textTurn(["不应出现的回答"], { member: "evil-provider/unknown" })], billing);
  const result = streamText({ model: g.model, prompt: "hi", onError: () => {} });
  const chunks = await collect(result.toUIMessageStream({ onError: () => "AGENT_SERVICE_UNAVAILABLE" }));
  assert.equal(visibleText(chunks as never), "");
  assert.ok(chunks.some(chunk => chunk.type === "error"));
  await g.settled();
  assert.equal(billing.calls.length, 1);
  assert.equal(billing.calls[0].error, "identity_failed");
  assert.equal(billing.calls[0].route, undefined);
  assert.equal(g.delivered(), 0);
});

test("missing gateway identity fails closed", async () => {
  const billing = createNoopBillingHooks();
  const g = guarded([textTurn(["hello"], { member: null })], billing);
  const result = streamText({ model: g.model, prompt: "hi", onError: () => {} });
  assert.equal(visibleText(await collect(result.toUIMessageStream({ onError: () => "x" })) as never), "");
  await g.settled();
  assert.equal(billing.calls[0].error, "identity_failed");
});

test("unpriced but allowed route is rejected by the billing hook (fail closed)", async () => {
  const billing = { ...createNoopBillingHooks(), acceptRoute: (route: { provider: string }) => { if (route.provider === "riic-glm") throw new Error("rate missing"); } };
  const g = guarded([textTurn(["hello"], { member: GLM_MEMBER })], billing);
  const result = streamText({ model: g.model, prompt: "hi", onError: () => {} });
  assert.equal(visibleText(await collect(result.toUIMessageStream({ onError: () => "x" })) as never), "");
  await g.settled();
  assert.equal(billing.calls[0].error, "identity_failed");
});

test("verified fallback route answers, updates replyModel and settles measured usage before finish", async () => {
  const order: string[] = [];
  const settlements: ModelCallSettlement[] = [];
  const billing: AgentBillingHooks = {
    async beginCall({ estimate }) { order.push(`begin:${estimate.maxOutputTokens}`); return { callId: "c1", maxOutputTokens: 512 }; },
    async finishCall(settlement) { order.push("finish-call"); settlements.push(settlement); },
  };
  const turn = textTurn(["你好"], { member: GLM_MEMBER });
  turn[turn.length - 1] = { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage(1000, 50, { cacheRead: 600 }, { prompt_tokens_details: { cache_write_tokens: 300 } }) };
  const g = guarded([turn], billing);
  const result = streamText({
    model: g.model, prompt: "hi", maxOutputTokens: 4096,
    onFinish: () => { order.push("sdk-finish"); },
  });
  assert.equal(await result.text, "你好");
  assert.deepEqual(g.replyModel(), { id: "glm", label: "GLM-5.3 Flash" });
  assert.equal(g.script.calls[0].maxOutputTokens, 512, "host ticket lowers the output cap");
  assert.deepEqual(order, ["begin:4096", "finish-call", "sdk-finish"]);
  assert.deepEqual(settlements[0].route, { provider: "riic-glm", model: "glm-5.3-flash" });
  assert.deepEqual(settlements[0].usage, { inputTokens: 1000, outputTokens: 50, cachedInputTokens: 600, cacheWriteTokens: 300 });
  assert.equal(settlements[0].finishReason, "stop");
  assert.equal(g.delivered(), 1);
});

test("per-model maxOutputTokens caps every call", async () => {
  const g = guarded([textTurn(["ok"])]);
  await streamText({ model: g.model, prompt: "hi", maxOutputTokens: 10_000_000 }).text;
  assert.equal(g.script.calls[0].maxOutputTokens, deepseek.maxOutputTokens);
});

test("guard penetrates every step of a multi-step tool loop (masking + settlement per call)", async () => {
  const billing = createNoopBillingHooks();
  const g = guarded([
    toolTurn("lookup", { q: "银灰" }),
    textTurn(["结果：机密", "代号已隐藏，", "完毕"]),
  ], billing);
  const result = streamText({
    model: g.model, prompt: "hi", stopWhen: stepCountIs(3),
    tools: { lookup: tool({ inputSchema: z.object({ q: z.string() }), execute: async ({ q }) => ({ name: q }) }) },
  });
  assert.equal(await result.text, "结果：***已隐藏，完毕");
  await g.settled();
  assert.equal(billing.calls.length, 2);
  assert.ok(billing.calls.every(call => !call.error && call.route?.provider === "riic-deepseek"));
  assert.deepEqual(g.events, [{ stage: "output", ruleIds: ["secret-word"] }]);
});

test("filtered tool-call input is rejected before any tool executes", async () => {
  let executed = false;
  const billing = createNoopBillingHooks();
  const g = guarded([toolTurn("lookup", { q: "机密代号" })], billing);
  const result = streamText({
    model: g.model, prompt: "hi", onError: () => {},
    tools: { lookup: tool({ inputSchema: z.object({ q: z.string() }), execute: async () => { executed = true; return {}; } }) },
  });
  await collect(result.toUIMessageStream({ onError: () => "x" }));
  assert.equal(executed, false);
  assert.deepEqual(g.events, [{ stage: "tool_input", ruleIds: ["secret-word"] }]);
  await g.settled();
  assert.equal(billing.calls.length, 1);
});

test("generate (non-streaming) calls are refused", async () => {
  const g = guarded([]);
  await assert.rejects(async () => g.model.doGenerate({ prompt: [] } as never), /stream-only/);
});

test("closed run rejects new calls", async () => {
  const g = guarded([textTurn(["x"])]);
  await g.close();
  const result = streamText({ model: g.model, prompt: "hi", onError: () => {} });
  const chunks = await collect(result.toUIMessageStream({ onError: () => "closed" }));
  assert.ok(chunks.some(chunk => chunk.type === "error"));
  assert.equal(g.script.calls.length, 0);
});

test("usage normalization: provider-neutral cache write, conflicts fail closed, unmeasured stays undefined", () => {
  assert.deepEqual(normalizeModelUsage(usage(10, 2, { cacheWrite: 4 })), { inputTokens: 10, outputTokens: 2, cachedInputTokens: 0, cacheWriteTokens: 4 });
  assert.deepEqual(normalizeModelUsage(usage(10, 2, {}, { cache_creation_input_tokens: 3 })), { inputTokens: 10, outputTokens: 2, cachedInputTokens: 0, cacheWriteTokens: 3 });
  assert.throws(() => normalizeModelUsage(usage(10, 2, { cacheWrite: 4 }, { prompt_tokens_details: { cache_write_tokens: 5 } })), GatewayUsageError);
  assert.throws(() => normalizeModelUsage(usage(10, 2, { cacheRead: 8, cacheWrite: 4 })), GatewayUsageError);
  assert.equal(normalizeModelUsage({ ...usage(), inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined } }), undefined);
});

test("model registry is declarative and extensible; vision capability is enforced", () => {
  const reg = new ModelRegistry();
  reg.register({ id: "qwen", label: "Qwen Max", provider: "riic-qwen", model: "qwen-max", protocol: "chat", capabilities: { vision: false, reasoning: true, longContext: true }, maxOutputTokens: 8192 });
  assert.deepEqual(reg.list().map(def => def.id), ["deepseek", "glm", "gpt", "qwen"]);
  const qwen = reg.resolve("qwen", { defaultId: "deepseek" });
  assert.equal(qwen.gatewayModel, "riic-qwen/qwen-max");
  assert.deepEqual(reg.resolve(undefined, { defaultId: "deepseek" }).routes.map(r => `${r.provider}/${r.model}`), [DEEPSEEK_MEMBER, GLM_MEMBER]);
  assert.throws(() => reg.resolve("gpt", { defaultId: "deepseek", isEnabled: def => def.id !== "gpt" }), AgentModelUnavailableError);
  assert.throws(() => reg.resolve("nope", { defaultId: "deepseek" }), AgentModelUnavailableError);
  const image = { role: "user" as const, content: [{ type: "file" as const, mediaType: "image/png", data: "AAAA" }] };
  assert.throws(() => estimateModelCall(deepseek, { prompt: [image] as never }), ModelCapabilityError);
  const gpt = reg.resolve("gpt", { defaultId: "deepseek" });
  assert.equal(estimateModelCall(gpt, { prompt: [image] as never }).imageCount, 1);
  assert.throws(() => estimateModelCall(gpt, { prompt: Array(5).fill(image) as never }), ModelCapabilityError);
  assert.throws(() => assertLoopbackGateway("https://example.com/v1"), /loopback/);
});
